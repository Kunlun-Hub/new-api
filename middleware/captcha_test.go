package middleware

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// setupCaptchaOptions installs captcha options and in-memory storage for a
// test, restoring the previous global state afterwards.
func setupCaptchaOptions(t *testing.T, options map[string]string) {
	t.Helper()
	previousOptionMap := common.OptionMap
	previousEnabled := common.TurnstileCheckEnabled
	previousRedisEnabled := common.RedisEnabled
	previousRedisClient := common.RDB
	previousNow := imageCaptchaNow
	t.Cleanup(func() {
		common.OptionMap = previousOptionMap
		common.TurnstileCheckEnabled = previousEnabled
		common.RedisEnabled = previousRedisEnabled
		common.RDB = previousRedisClient
		imageCaptchaNow = previousNow
		imageCaptchaMemoryMu.Lock()
		imageCaptchaMemory = map[string]imageCaptchaEntry{}
		imageCaptchaMemoryMu.Unlock()
	})
	common.OptionMap = options
	common.TurnstileCheckEnabled = false
	common.RedisEnabled = false
	common.RDB = nil
	imageCaptchaMemoryMu.Lock()
	imageCaptchaMemory = map[string]imageCaptchaEntry{}
	imageCaptchaMemoryMu.Unlock()
}

func TestImageCaptchaGenerateAndVerifySingleUse(t *testing.T) {
	setupCaptchaOptions(t, map[string]string{"CaptchaProvider": "image"})
	ctx := context.Background()

	id, dataURI, err := createImageCaptcha(ctx)
	require.NoError(t, err)
	assert.NotEmpty(t, id)
	assert.True(t, strings.HasPrefix(dataURI, "data:image/png;base64,"))

	// Recover the answer hash to prove a correct answer verifies exactly
	// once; the plaintext answer is never stored.
	storedHash, found, err := consumeImageCaptcha(ctx, id)
	require.NoError(t, err)
	require.True(t, found)
	assert.Len(t, storedHash, 64)

	// Re-store a known answer and verify it (case-insensitively) once.
	require.NoError(t, storeImageCaptcha(ctx, "known-id", hashImageCaptchaAnswer("AbC12")))
	require.NoError(t, verifyImageCaptcha(ctx, "known-id", "abc12"))
	assert.Error(t, verifyImageCaptcha(ctx, "known-id", "abc12"), "second use must fail")
}

func TestImageCaptchaWrongAnswerBurnsChallenge(t *testing.T) {
	setupCaptchaOptions(t, map[string]string{"CaptchaProvider": "image"})
	ctx := context.Background()
	require.NoError(t, storeImageCaptcha(ctx, "wrong-id", hashImageCaptchaAnswer("XYZ99")))
	assert.Error(t, verifyImageCaptcha(ctx, "wrong-id", "nope1"))
	assert.Error(t, verifyImageCaptcha(ctx, "wrong-id", "XYZ99"), "challenge must be burned after a wrong attempt")
}

func TestImageCaptchaExpiry(t *testing.T) {
	setupCaptchaOptions(t, map[string]string{"CaptchaProvider": "image"})
	ctx := context.Background()
	base := time.Now()
	imageCaptchaNow = func() time.Time { return base }
	require.NoError(t, storeImageCaptcha(ctx, "expiry-id", hashImageCaptchaAnswer("ABC12")))
	imageCaptchaNow = func() time.Time { return base.Add(imageCaptchaTTL + time.Second) }
	assert.Error(t, verifyImageCaptcha(ctx, "expiry-id", "ABC12"))
}

func TestCaptchaCheckProviderOffPasses(t *testing.T) {
	gin.SetMode(gin.TestMode)
	setupCaptchaOptions(t, map[string]string{"CaptchaProvider": "off"})

	router := gin.New()
	router.GET("/protected", CaptchaCheck("login"), func(c *gin.Context) {
		c.Status(http.StatusNoContent)
	})
	response := httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/protected", nil))
	assert.Equal(t, http.StatusNoContent, response.Code)
}

func TestCaptchaCheckImageProviderDispatch(t *testing.T) {
	gin.SetMode(gin.TestMode)
	setupCaptchaOptions(t, map[string]string{"CaptchaProvider": "image"})
	require.NoError(t, storeImageCaptcha(context.Background(), "dispatch-id", hashImageCaptchaAnswer("K7M2P")))

	router := gin.New()
	router.GET("/protected", CaptchaCheck("login"), func(c *gin.Context) {
		c.Status(http.StatusNoContent)
	})

	request := httptest.NewRequest(http.MethodGet, "/protected", nil)
	request.Header.Set("X-Captcha-Token", `{"id":"dispatch-id","answer":"k7m2p"}`)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	assert.Equal(t, http.StatusNoContent, response.Code)

	// Missing token is rejected while a provider is active.
	response = httptest.NewRecorder()
	router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/protected", nil))
	assert.NotEqual(t, http.StatusNoContent, response.Code)
}

func TestVerifyGeetestSignsLotNumber(t *testing.T) {
	var receivedSign string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.NoError(t, r.ParseForm())
		receivedSign = r.PostForm.Get("sign_token")
		assert.Equal(t, "captcha-id", r.URL.Query().Get("captcha_id"))
		_, _ = w.Write([]byte(`{"result":"success","reason":""}`))
	}))
	defer server.Close()

	err := verifyGeetest(context.Background(), server.Client(), server.URL, "captcha-id", "captcha-key", geetestPayload{
		LotNumber: "lot-1", CaptchaOutput: "out", PassToken: "pass", GenTime: "123",
	})
	require.NoError(t, err)
	mac := hmac.New(sha256.New, []byte("captcha-key"))
	mac.Write([]byte("lot-1"))
	assert.Equal(t, hex.EncodeToString(mac.Sum(nil)), receivedSign)
}

func TestVerifyTencentLegacyAndTC3(t *testing.T) {
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "12345", r.URL.Query().Get("aid"))
		assert.Equal(t, "ticket-1", r.URL.Query().Get("Ticket"))
		_, _ = w.Write([]byte(`{"response":"1","evil_level":"0"}`))
	}))
	defer legacy.Close()

	cfg := tencentCaptchaConfig{AppID: "12345", AppSecretKey: "app-secret", LegacyURL: legacy.URL}
	require.NoError(t, verifyTencentCaptcha(context.Background(), legacy.Client(), cfg,
		tencentPayload{Ticket: "ticket-1", Randstr: "@abc"}, "192.0.2.1"))

	// TC3 signing header shape (transport needs a real Tencent endpoint).
	cfg.SecretID = "AKIDEXAMPLE"
	cfg.SecretKey = "secret-key"
	cfg.APIHost = "captcha.tencentcloudapi.com"
	header := tencentTC3Authorization(cfg, []byte(`{"CaptchaType":9}`), 1700000000)
	assert.True(t, strings.HasPrefix(header, "TC3-HMAC-SHA256 Credential=AKIDEXAMPLE/"))
	assert.Contains(t, header, "/captcha/tc3_request")
	assert.Contains(t, header, "SignedHeaders=content-type;host, Signature=")
}
