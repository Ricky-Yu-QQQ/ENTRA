package stream

import (
	"io"
	"net"
)

// Proxy preserves TCP half-closes in both directions. The input can contain
// bytes already buffered during an HTTP upgrade.
func Proxy(left, right net.Conn, input io.Reader) {
	defer left.Close()
	defer right.Close()
	done := make(chan struct{})
	go func() {
		copyStream(right, input)
		close(done)
	}()
	copyStream(left, right)
	<-done
}

func copyStream(to net.Conn, from io.Reader) {
	_, err := io.Copy(to, from)
	if stream, ok := to.(interface{ CloseWrite() error }); ok && err == nil {
		stream.CloseWrite()
	} else {
		to.Close()
	}
}
