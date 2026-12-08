package tailnet

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"entra/native-tailnet/internal/stream"

	"tailscale.com/client/local"
	"tailscale.com/net/netmon"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

type Network interface {
	Snapshot() string
}

type Client struct {
	node    *tsnet.Server
	local   *local.Client
	dial    func(context.Context, string, string) (net.Conn, error)
	mu      sync.Mutex
	proxies map[string]*peerProxy
	closed  bool
}

type peerProxy struct {
	port   int
	socket net.Listener
	cancel context.CancelFunc
}

func Open(directory, hostname string, network Network) (*Client, error) {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return nil, err
	}
	// tsnet initializes socket statistics even with log uploads disabled.
	// Android's app process has no usable default directory for that state.
	if err := os.Setenv("TS_LOGS_DIR", directory); err != nil {
		return nil, err
	}
	os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		var snapshots []struct {
			Name      string
			Index     int
			Up        bool
			Loopback  bool
			Addresses []string
		}
		if err := json.Unmarshal([]byte(network.Snapshot()), &snapshots); err != nil {
			return nil, err
		}
		result := make([]netmon.Interface, 0, len(snapshots))
		for _, snapshot := range snapshots {
			iface := net.Interface{Index: snapshot.Index, Name: snapshot.Name}
			if snapshot.Up {
				iface.Flags |= net.FlagUp
			}
			if snapshot.Loopback {
				iface.Flags |= net.FlagLoopback
			}
			var addresses []net.Addr
			for _, raw := range snapshot.Addresses {
				if ip, network, err := net.ParseCIDR(raw); err == nil {
					addresses = append(addresses, &net.IPNet{IP: ip, Mask: network.Mask})
				}
			}
			result = append(result, netmon.Interface{Interface: &iface, AltAddrs: addresses})
		}
		return result, nil
	})
	node := &tsnet.Server{Dir: directory, Hostname: hostname, Logf: logger.Discard, UserLogf: logger.Discard}
	local, err := node.LocalClient()
	if err != nil {
		return nil, err
	}
	return &Client{node: node, local: local, dial: node.Dial, proxies: make(map[string]*peerProxy)}, nil
}

func (c *Client) Status() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	status, err := c.local.StatusWithoutPeers(ctx)
	if err != nil {
		return "", err
	}
	payload := map[string]string{"state": status.BackendState, "loginUrl": status.AuthURL}
	if status.Self != nil {
		payload["dnsName"] = strings.TrimSuffix(status.Self.DNSName, ".")
		if len(status.Self.TailscaleIPs) > 0 {
			payload["selfIp"] = status.Self.TailscaleIPs[0].String()
		}
	}
	result, err := json.Marshal(payload)
	return string(result), err
}

func address(host string, port int) (string, error) {
	ip, err := netip.ParseAddr(host)
	isTailnet := err == nil && tsaddr.IsTailscaleIP(ip) || strings.HasSuffix(strings.ToLower(host), ".ts.net")
	if !isTailnet || port < 1 || port > 65535 {
		return "", errors.New("Invalid Tailnet peer")
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}

func (c *Client) StartProxy(host string, port int) (int, error) {
	target, err := address(host, port)
	if err != nil {
		return 0, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, net.ErrClosed
	}
	if proxy := c.proxies[target]; proxy != nil {
		return proxy.port, nil
	}
	socket, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	proxy := &peerProxy{port: socket.Addr().(*net.TCPAddr).Port, socket: socket, cancel: cancel}
	c.proxies[target] = proxy
	go c.acceptProxy(ctx, socket, target)
	return proxy.port, nil
}

func (c *Client) acceptProxy(ctx context.Context, socket net.Listener, target string) {
	for {
		local, err := socket.Accept()
		if err != nil {
			return
		}
		go func() {
			defer local.Close()
			stop := context.AfterFunc(ctx, func() { local.Close() })
			defer stop()
			dial, cancel := context.WithTimeout(ctx, 8*time.Second)
			peer, err := c.dial(dial, "tcp", target)
			cancel()
			if err == nil {
				stream.Proxy(local, peer, local)
			}
		}()
	}
}

func (c *Client) StopProxy() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closeProxies()
}

func (c *Client) closeProxies() {
	for target, proxy := range c.proxies {
		proxy.cancel()
		proxy.socket.Close()
		delete(c.proxies, target)
	}
}

func (c *Client) UpdateDefaultRoute(name string) {
	netmon.UpdateLastKnownDefaultRouteInterface(name)
	c.node.Sys().NetMon.Get().InjectEvent()
}

func (c *Client) Probe(host string, port int) (string, error) {
	target, err := address(host, port)
	if err != nil {
		return "", err
	}
	transport := &http.Transport{DialContext: c.node.Dial}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second}
	reply, err := client.Get("http://" + target + "/health")
	if err != nil {
		return "", err
	}
	defer reply.Body.Close()
	body, err := json.Marshal(map[string]any{"ok": reply.StatusCode == http.StatusOK, "status": reply.StatusCode})
	return string(body), err
}

func (c *Client) Logout() error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	err := c.local.Logout(ctx)
	return errors.Join(err, c.Close())
}

func (c *Client) Close() error {
	c.mu.Lock()
	c.closed = true
	c.closeProxies()
	c.mu.Unlock()
	return c.node.Close()
}
