package tailnet

import (
	"bufio"
	"context"
	"io"
	"net"
	"strconv"
	"testing"
	"time"
)

func TestPeerProxiesKeepIndependentConnections(t *testing.T) {
	client := &Client{
		proxies: make(map[string]*peerProxy),
		dial: func(_ context.Context, _ string, target string) (net.Conn, error) {
			local, remote := net.Pipe()
			go func() {
				defer remote.Close()
				io.WriteString(remote, target+"\n")
				io.Copy(remote, remote)
			}()
			return local, nil
		},
	}
	defer client.StopProxy()
	open := func(host string) (*bufio.Reader, net.Conn) {
		port, err := client.StartProxy(host, 3192)
		if err != nil {
			t.Fatal(err)
		}
		conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		conn.SetDeadline(time.Now().Add(2 * time.Second))
		reader := bufio.NewReader(conn)
		line, err := reader.ReadString('\n')
		if err != nil || line != host+":3192\n" {
			t.Fatalf("peer %q read %q: %v", host, line, err)
		}
		return reader, conn
	}
	first, firstSocket := open("linux-a.example.ts.net")
	second, secondSocket := open("linux-b.example.ts.net")
	for _, peer := range []struct {
		reader *bufio.Reader
		conn   net.Conn
	}{{first, firstSocket}, {second, secondSocket}} {
		io.WriteString(peer.conn, "still connected\n")
		if line, err := peer.reader.ReadString('\n'); line != "still connected\n" || err != nil {
			t.Fatalf("the other peer interrupted the connection: %q %v", line, err)
		}
	}
}
