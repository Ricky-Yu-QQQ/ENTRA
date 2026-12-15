package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"entra/native-tailnet/internal/stream"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

const localHost = "local-tailscaled.sock"

type bridge struct {
	tailnet  *tsnet.Server
	client   *local.Client
	mu       sync.Mutex
	listener net.Listener
	port     int
}

func main() {
	socket := flag.String("socket", "", "Private ENTRA control socket")
	state := flag.String("state", "", "Private Tailnet state directory")
	name := flag.String("hostname", "", "Tailnet device name")
	flag.Parse()
	if *socket == "" || *state == "" || *name == "" {
		log.Fatal("Missing ENTRA Tailnet runtime configuration")
	}
	// Sign-in is driven by ENTRA's explicit device-login flow.
	for _, key := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_ID_TOKEN", "TSNET_FORCE_LOGIN"} {
		os.Unsetenv(key)
	}
	os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	if err := serve(*socket, *state, *name); err != nil {
		log.Fatal(err)
	}
}

func serve(socket, state, name string) error {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer cancel()
	node := &tsnet.Server{Dir: state, Hostname: name, Logf: logger.Discard, UserLogf: logger.Discard}
	client, err := node.LocalClient()
	if err != nil {
		return err
	}
	defer node.Close()
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	runtime := &bridge{tailnet: node, client: client}
	server := &http.Server{
		Handler: http.HandlerFunc(runtime.handle), ReadHeaderTimeout: 5 * time.Second,
	}
	go func() { <-ctx.Done(); server.Close() }()
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func (b *bridge) handle(w http.ResponseWriter, req *http.Request) {
	if req.Host != localHost {
		http.Error(w, "Invalid Tailnet control request", http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), 8*time.Second)
	defer cancel()
	switch req.Method + " " + req.URL.Path {
	case "GET /localapi/v0/status":
		if state, err := b.client.StatusWithoutPeers(ctx); err == nil {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(state)
			return
		}
	case "POST /entra/login":
		if req.URL.Query().Get("switch") == "true" {
			if err := b.client.Logout(ctx); err != nil {
				break
			}
		}
		if err := b.client.StartLoginInteractive(ctx); err == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	case "POST /entra/listen":
		port := req.URL.Query().Get("port")
		if validPort(port) && b.listen(ctx, port) == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	case "POST /entra/ping":
		if result, ok := b.ping(ctx, req.URL.Query().Get("host")); ok {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(result)
			return
		}
	case "POST /localapi/v0/dial":
		b.dial(ctx, w, req)
		return
	default:
		http.NotFound(w, req)
		return
	}
	http.Error(w, "Tailnet operation unavailable", http.StatusServiceUnavailable)
}

type tailnetLink struct {
	Path      string  `json:"path"`
	LatencyMs float64 `json:"latencyMs"`
}

func (b *bridge) ping(ctx context.Context, host string) (tailnetLink, bool) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	ip := b.peerIP(ctx, host)
	if !tsaddr.IsTailscaleIP(ip) {
		return tailnetLink{}, false
	}
	result, err := b.client.Ping(ctx, ip, tailcfg.PingDisco)
	if err != nil || result.Err != "" || result.IsLocalIP {
		return tailnetLink{}, false
	}
	path := ""
	switch {
	case result.PeerRelay != "":
		path = "peer-relay"
	case result.DERPRegionID != 0:
		path = "derp"
	case result.Endpoint != "":
		path = "direct"
	default:
		return tailnetLink{}, false
	}
	return tailnetLink{Path: path, LatencyMs: result.LatencySeconds * 1000}, true
}

func (b *bridge) peerIP(ctx context.Context, host string) netip.Addr {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip
	}
	if !strings.HasSuffix(strings.ToLower(host), ".ts.net") {
		return netip.Addr{}
	}
	state, err := b.client.Status(ctx)
	if err != nil {
		return netip.Addr{}
	}
	for _, peer := range state.Peer {
		if strings.EqualFold(strings.TrimSuffix(peer.DNSName, "."), host) && len(peer.TailscaleIPs) > 0 {
			return peer.TailscaleIPs[0]
		}
	}
	return netip.Addr{}
}

func validPort(port string) bool {
	value, err := strconv.Atoi(port)
	return err == nil && value > 0 && value < 65536 && strconv.Itoa(value) == port
}

func (b *bridge) listen(ctx context.Context, port string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	number, _ := strconv.Atoi(port)
	if b.listener != nil && b.port == number {
		return nil
	}
	// This state directory is private to ENTRA. Clear any prior Serve rules
	// after login, when the backend has its network map.
	if err := b.client.SetServeConfig(ctx, &ipn.ServeConfig{}); err != nil {
		return err
	}
	// tsnet drops traffic for ports without a listener. Unlike generic
	// userspace tailscaled, it does not forward other ports to host loopback.
	listener, err := b.tailnet.Listen("tcp", ":"+port)
	if err != nil {
		return err
	}
	if _, err = b.client.EditPrefs(ctx, &ipn.MaskedPrefs{ShieldsUpSet: true}); err != nil {
		listener.Close()
		return err
	}
	if b.listener != nil {
		b.listener.Close()
	}
	b.listener, b.port = listener, number
	go accept(listener, net.JoinHostPort("127.0.0.1", port))
	return nil
}

func accept(listener net.Listener, target string) {
	for {
		peer, err := listener.Accept()
		if err != nil {
			return
		}
		go func() {
			local, err := net.DialTimeout("tcp", target, 5*time.Second)
			if err != nil {
				peer.Close()
				return
			}
			stream.Proxy(peer, local, peer)
		}()
	}
}

func (b *bridge) dial(ctx context.Context, w http.ResponseWriter, req *http.Request) {
	host, port := req.Header.Get("Dial-Host"), req.Header.Get("Dial-Port")
	address, err := netip.ParseAddr(host)
	allowed := err == nil && tsaddr.IsTailscaleIP(address) || strings.HasSuffix(strings.ToLower(host), ".ts.net")
	if !allowed || !validPort(port) || req.Header.Get("Upgrade") != "ts-dial" {
		http.Error(w, "Invalid Tailnet address", http.StatusBadRequest)
		return
	}
	peer, err := b.tailnet.Dial(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		http.Error(w, "Tailnet host unavailable", http.StatusBadGateway)
		return
	}
	local, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		peer.Close()
		return
	}
	if _, err = buffered.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: ts-dial\r\n\r\n"); err == nil {
		err = buffered.Flush()
	}
	if err != nil {
		local.Close()
		peer.Close()
		return
	}
	stream.Proxy(local, peer, buffered)
}
