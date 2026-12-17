package common

import (
	"net"
	"strings"

	"github.com/gin-gonic/gin"
)

// RealClientIP returns the client IP to store on a log entry.
//
// EdgeOne origin requests carry EO-LOG-UUID and EO-Connecting-IP by default;
// X-Real-IP is trusted only on such requests, so a client connecting
// directly cannot spoof its logged IP with an X-Real-IP header alone.
// EdgeOne overwrites EO-Connecting-IP with the address that connected to
// the edge, while a client-supplied X-Real-IP may be passed through
// unchanged, so when the two disagree EO-Connecting-IP wins. When
// X-Real-IP is absent or invalid, EO-Connecting-IP is used.
//
// All other requests fall back to gin's ClientIP: forwarded headers are
// honored only when the connection comes from a trusted proxy
// (TRUSTED_PROXIES), otherwise the connection IP is returned.
//
// Note that EdgeOne headers are a routing signal, not authentication: a
// client that can reach the origin directly can forge them together with
// X-Real-IP. Restricting origin access to EdgeOne (or configuring
// TRUSTED_PROXIES with its ranges) remains a deployment concern.
func RealClientIP(c *gin.Context) string {
	if c == nil || c.Request == nil {
		return ""
	}
	if isEdgeOneRequest(c) {
		connectingIP := parseIPHeader(c.GetHeader("EO-Connecting-IP"))
		realIP := parseIPHeader(c.GetHeader("X-Real-IP"))
		if connectingIP != "" && realIP != "" && connectingIP != realIP {
			return connectingIP
		}
		if realIP != "" {
			return realIP
		}
		if connectingIP != "" {
			return connectingIP
		}
	}
	return c.ClientIP()
}

func isEdgeOneRequest(c *gin.Context) bool {
	if strings.TrimSpace(c.GetHeader("EO-LOG-UUID")) != "" {
		return true
	}
	return parseIPHeader(c.GetHeader("EO-Connecting-IP")) != ""
}

func parseIPHeader(value string) string {
	first, _, _ := strings.Cut(value, ",")
	ip := net.ParseIP(strings.TrimSpace(first))
	if ip == nil {
		return ""
	}
	return ip.String()
}
