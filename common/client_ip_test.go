package common

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRealClientIP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tests := []struct {
		name       string
		remoteAddr string
		headers    map[string]string
		want       string
	}{
		{
			name:       "direct request with spoofed X-Real-IP is not trusted",
			remoteAddr: "203.0.113.9:51000",
			headers:    map[string]string{"X-Real-IP": "198.51.100.7"},
			want:       "203.0.113.9",
		},
		{
			name:       "EdgeOne request trusts X-Real-IP",
			remoteAddr: "203.0.113.20:51000",
			headers: map[string]string{
				"EO-LOG-UUID":      "4105283880544427145",
				"EO-Connecting-IP": "198.51.100.7",
				"X-Real-IP":        "198.51.100.7",
			},
			want: "198.51.100.7",
		},
		{
			name:       "EdgeOne request without X-Real-IP uses EO-Connecting-IP",
			remoteAddr: "203.0.113.20:51000",
			headers: map[string]string{
				"EO-LOG-UUID":      "4105283880544427145",
				"EO-Connecting-IP": "198.51.100.8",
			},
			want: "198.51.100.8",
		},
		{
			name:       "client-spoofed X-Real-IP passed through EdgeOne loses to EO-Connecting-IP",
			remoteAddr: "203.0.113.20:51000",
			headers: map[string]string{
				"EO-LOG-UUID":      "4105283880544427145",
				"EO-Connecting-IP": "198.51.100.9",
				"X-Real-IP":        "192.0.2.1",
			},
			want: "198.51.100.9",
		},
		{
			name:       "ordinary request uses the connection IP",
			remoteAddr: "203.0.113.10:51000",
			want:       "203.0.113.10",
		},
		{
			name:       "trusted proxy request uses the forwarded IP",
			remoteAddr: "10.0.0.5:51000",
			headers:    map[string]string{"X-Real-IP": "198.51.100.11"},
			want:       "198.51.100.11",
		},
		{
			name:       "invalid X-Real-IP on an EdgeOne request falls back to EO-Connecting-IP",
			remoteAddr: "203.0.113.20:51000",
			headers: map[string]string{
				"EO-LOG-UUID":      "4105283880544427145",
				"EO-Connecting-IP": "198.51.100.12",
				"X-Real-IP":        "not-an-ip",
			},
			want: "198.51.100.12",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			engine := gin.New()
			trustedProxies, _, err := ResolveTrustedProxies("")
			require.NoError(t, err)
			require.NoError(t, ConfigureTrustedProxies(engine, trustedProxies))
			var got string
			engine.GET("/", func(c *gin.Context) {
				got = RealClientIP(c)
				c.Status(http.StatusOK)
			})
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = tt.remoteAddr
			for key, value := range tt.headers {
				req.Header.Set(key, value)
			}
			engine.ServeHTTP(httptest.NewRecorder(), req)
			assert.Equal(t, tt.want, got)
		})
	}
}
