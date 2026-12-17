package middleware

// Multi-provider human verification.
//
// The client sends one opaque token through the existing channel
// (X-Captcha-Token / X-Turnstile-Token header, or ?captcha= / ?turnstile=
// query). For Turnstile the token is the raw widget token (legacy format).
// For the other providers it is a JSON object:
//
//	image:   {"id":"...","answer":"abc12"}
//	geetest: {"lot_number":"...","captcha_output":"...","pass_token":"...","gen_time":"..."}
//	tencent: {"ticket":"...","randstr":"..."}

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/gin-gonic/gin"
	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/math/fixed"
)

const (
	captchaTokenMaxLength   = 8192
	captchaResponseMaxBytes = 64 << 10

	imageCaptchaTTL          = 5 * time.Minute
	imageCaptchaLength       = 5
	imageCaptchaKeyPrefix    = "captcha:image:"
	imageCaptchaAlphabet     = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
	imageCaptchaGenerateMax  = 30 // per IP per minute
	geetestValidateURL       = "https://gcaptcha4.geetest.com/validate"
	tencentCaptchaAPIHost    = "captcha.tencentcloudapi.com"
	tencentCaptchaLegacyURL  = "https://ssl.captcha.qq.com/ticket/verify"
	tencentCaptchaAPIVersion = "2019-07-22"
)

var captchaHTTPClient = &http.Client{Timeout: 10 * time.Second}

// CaptchaCheck is the provider-dispatching successor of TurnstileCheck.
func CaptchaCheck(action string) gin.HandlerFunc {
	return turnstileCheckWithActions(turnstileSiteverifyURL, turnstileHTTPClient, []string{action})
}

// CaptchaCheckForJSONIntent is the JSON-intent variant of CaptchaCheck.
func CaptchaCheckForJSONIntent(action string, intent string, additionalActions ...string) gin.HandlerFunc {
	actions := append([]string{action}, additionalActions...)
	return turnstileCheckForJSONIntent(turnstileSiteverifyURL, turnstileHTTPClient, actions, intent)
}

func captchaTokenFromRequest(c *gin.Context) string {
	for _, header := range []string{"X-Captcha-Token", "X-Turnstile-Token"} {
		if token := strings.TrimSpace(c.GetHeader(header)); token != "" {
			return token
		}
	}
	for _, query := range []string{"captcha", "turnstile"} {
		if token := strings.TrimSpace(c.Query(query)); token != "" {
			return token
		}
	}
	return ""
}

// verifyCaptchaProvider verifies a non-Turnstile token. It returns an error
// for any failure, including misconfiguration (fail closed).
func verifyCaptchaProvider(ctx context.Context, provider string, token string, clientIP string) error {
	switch provider {
	case common.CaptchaProviderImage:
		var payload struct {
			ID     string `json:"id"`
			Answer string `json:"answer"`
		}
		if err := common.UnmarshalJsonStr(token, &payload); err != nil {
			return fmt.Errorf("decode image captcha payload: %w", err)
		}
		return verifyImageCaptcha(ctx, payload.ID, payload.Answer)
	case common.CaptchaProviderGeetest:
		var payload geetestPayload
		if err := common.UnmarshalJsonStr(token, &payload); err != nil {
			return fmt.Errorf("decode geetest payload: %w", err)
		}
		return verifyGeetest(ctx, captchaHTTPClient, geetestValidateURL,
			common.CaptchaOption("GeetestCaptchaId"),
			common.CaptchaOption("GeetestCaptchaKey"), payload)
	case common.CaptchaProviderTencent:
		var payload tencentPayload
		if err := common.UnmarshalJsonStr(token, &payload); err != nil {
			return fmt.Errorf("decode tencent captcha payload: %w", err)
		}
		return verifyTencentCaptcha(ctx, captchaHTTPClient, tencentConfigFromOptions(), payload, clientIP)
	default:
		return fmt.Errorf("unknown captcha provider %q", provider)
	}
}

// ---------------------------------------------------------------------------
// Self-hosted image captcha
// ---------------------------------------------------------------------------

type imageCaptchaEntry struct {
	answerHash string
	expiresAt  time.Time
}

var (
	imageCaptchaMemory          = map[string]imageCaptchaEntry{}
	imageCaptchaMemoryMu        sync.Mutex
	imageCaptchaNow             = time.Now
	imageCaptchaGenerateLimiter common.InMemoryRateLimiter
)

func hashImageCaptchaAnswer(answer string) string {
	digest := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(answer))))
	return hex.EncodeToString(digest[:])
}

func randomImageCaptchaAnswer() (string, error) {
	var builder strings.Builder
	for i := 0; i < imageCaptchaLength; i++ {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(imageCaptchaAlphabet))))
		if err != nil {
			return "", err
		}
		builder.WriteByte(imageCaptchaAlphabet[n.Int64()])
	}
	return builder.String(), nil
}

func randomCaptchaID() (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw), nil
}

// createImageCaptcha generates a challenge, stores its (hashed) answer with a
// 5-minute TTL and returns the id plus a PNG data URI.
func createImageCaptcha(ctx context.Context) (id string, dataURI string, err error) {
	answer, err := randomImageCaptchaAnswer()
	if err != nil {
		return "", "", err
	}
	id, err = randomCaptchaID()
	if err != nil {
		return "", "", err
	}
	pngBytes, err := renderImageCaptchaPNG(answer)
	if err != nil {
		return "", "", err
	}
	if err := storeImageCaptcha(ctx, id, hashImageCaptchaAnswer(answer)); err != nil {
		return "", "", err
	}
	return id, "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes), nil
}

func storeImageCaptcha(ctx context.Context, id string, answerHash string) error {
	if common.RedisEnabled {
		if common.RDB == nil {
			return fmt.Errorf("Redis client is not initialized")
		}
		return common.RDB.Set(ctx, imageCaptchaKeyPrefix+id, answerHash, imageCaptchaTTL).Err()
	}
	imageCaptchaMemoryMu.Lock()
	defer imageCaptchaMemoryMu.Unlock()
	now := imageCaptchaNow()
	for key, entry := range imageCaptchaMemory {
		if now.After(entry.expiresAt) {
			delete(imageCaptchaMemory, key)
		}
	}
	imageCaptchaMemory[id] = imageCaptchaEntry{answerHash: answerHash, expiresAt: now.Add(imageCaptchaTTL)}
	return nil
}

// consumeImageCaptcha atomically removes and returns the stored answer hash,
// enforcing single use. found=false means unknown or expired.
func consumeImageCaptcha(ctx context.Context, id string) (string, bool, error) {
	if common.RedisEnabled {
		if common.RDB == nil {
			return "", false, fmt.Errorf("Redis client is not initialized")
		}
		// GET+DEL in one script so a challenge can only be consumed once.
		result, err := common.RDB.Eval(ctx,
			"local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]) end; return v",
			[]string{imageCaptchaKeyPrefix + id}).Result()
		if err != nil {
			return "", false, err
		}
		value, ok := result.(string)
		return value, ok && value != "", nil
	}
	imageCaptchaMemoryMu.Lock()
	defer imageCaptchaMemoryMu.Unlock()
	entry, ok := imageCaptchaMemory[id]
	if !ok {
		return "", false, nil
	}
	delete(imageCaptchaMemory, id)
	if imageCaptchaNow().After(entry.expiresAt) {
		return "", false, nil
	}
	return entry.answerHash, true, nil
}

func verifyImageCaptcha(ctx context.Context, id string, answer string) error {
	id = strings.TrimSpace(id)
	if id == "" || strings.TrimSpace(answer) == "" {
		return fmt.Errorf("image captcha id or answer is empty")
	}
	// Consume first: every attempt burns the challenge, right or wrong.
	storedHash, found, err := consumeImageCaptcha(ctx, id)
	if err != nil {
		return fmt.Errorf("consume image captcha: %w", err)
	}
	if !found {
		return fmt.Errorf("image captcha expired or already used")
	}
	if !hmac.Equal([]byte(storedHash), []byte(hashImageCaptchaAnswer(answer))) {
		return fmt.Errorf("image captcha answer mismatch")
	}
	return nil
}

// GenerateImageCaptcha serves GET /api/captcha/image. It is rate limited per
// IP and only available while the image provider is active.
func GenerateImageCaptcha(c *gin.Context) {
	if common.EffectiveCaptchaProvider() != common.CaptchaProviderImage {
		common.ApiErrorT(c, "Captcha verification failed, please refresh and try again!")
		c.Abort()
		return
	}
	if !allowImageCaptchaGenerate(c) {
		c.JSON(http.StatusTooManyRequests, gin.H{"success": false, "message": "Too many requests"})
		c.Abort()
		return
	}
	id, dataURI, err := createImageCaptcha(c.Request.Context())
	if err != nil {
		common.SysLog("Generate image captcha failed: " + err.Error())
		common.ApiErrorT(c, "Captcha verification failed, please refresh and try again!")
		c.Abort()
		return
	}
	c.Header("Cache-Control", "no-store")
	common.ApiSuccess(c, gin.H{"id": id, "image": dataURI})
}

func allowImageCaptchaGenerate(c *gin.Context) bool {
	key := "captcha:image:generate:" + c.ClientIP()
	if common.RedisEnabled && common.RDB != nil {
		ctx := c.Request.Context()
		count, err := common.RDB.Incr(ctx, key).Result()
		if err != nil {
			return false
		}
		if count == 1 {
			_ = common.RDB.Expire(ctx, key, time.Minute).Err()
		}
		return count <= imageCaptchaGenerateMax
	}
	imageCaptchaGenerateLimiter.Init(time.Minute)
	return imageCaptchaGenerateLimiter.Request(key, imageCaptchaGenerateMax, 60)
}

func renderImageCaptchaPNG(answer string) ([]byte, error) {
	const width, height = 180, 60
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	bg := color.RGBA{R: 243, G: 244, B: 246, A: 255}
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.Set(x, y, bg)
		}
	}
	randIntn := func(n int) int {
		v, err := rand.Int(rand.Reader, big.NewInt(int64(n)))
		if err != nil {
			return 0
		}
		return int(v.Int64())
	}
	// Noise dots and lines.
	for i := 0; i < 220; i++ {
		img.Set(randIntn(width), randIntn(height), color.RGBA{
			R: uint8(120 + randIntn(120)), G: uint8(120 + randIntn(120)), B: uint8(120 + randIntn(120)), A: 255,
		})
	}
	for i := 0; i < 5; i++ {
		x0, y0 := randIntn(width), randIntn(height)
		x1, y1 := randIntn(width), randIntn(height)
		lineColor := color.RGBA{R: uint8(90 + randIntn(120)), G: uint8(90 + randIntn(120)), B: uint8(90 + randIntn(120)), A: 255}
		steps := 60
		for s := 0; s <= steps; s++ {
			x := x0 + (x1-x0)*s/steps
			y := y0 + (y1-y0)*s/steps
			if x >= 0 && x < width && y >= 0 && y < height {
				img.Set(x, y, lineColor)
			}
		}
	}
	// Characters: basicfont glyphs scaled 3x with per-character jitter.
	const scale = 3
	face := basicfont.Face7x13
	for i, ch := range answer {
		_, glyph, _, _, ok := face.Glyph(fixed.P(0, 0), ch)
		if !ok {
			continue
		}
		bounds := glyph.Bounds()
		originX := 14 + i*32 + randIntn(7) - 3
		originY := 14 + randIntn(9) - 4
		fg := color.RGBA{R: uint8(20 + randIntn(70)), G: uint8(20 + randIntn(70)), B: uint8(90 + randIntn(110)), A: 255}
		for gy := bounds.Min.Y; gy < bounds.Max.Y; gy++ {
			for gx := bounds.Min.X; gx < bounds.Max.X; gx++ {
				if glyph.At(gx, gy).(color.Alpha).A == 0 {
					continue
				}
				for dy := 0; dy < scale; dy++ {
					for dx := 0; dx < scale; dx++ {
						x := originX + (gx-bounds.Min.X)*scale + dx
						y := originY + (gy-bounds.Min.Y)*scale + dy
						if x >= 0 && x < width && y >= 0 && y < height {
							img.Set(x, y, fg)
						}
					}
				}
			}
		}
	}
	// Keep the font import honest if glyph rendering changes.
	_ = font.Drawer{}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ---------------------------------------------------------------------------
// GeeTest v4
// ---------------------------------------------------------------------------

type geetestPayload struct {
	LotNumber     string `json:"lot_number"`
	CaptchaOutput string `json:"captcha_output"`
	PassToken     string `json:"pass_token"`
	GenTime       string `json:"gen_time"`
}

func verifyGeetest(ctx context.Context, client *http.Client, validateURL string, captchaID string, captchaKey string, payload geetestPayload) error {
	if captchaID == "" || captchaKey == "" {
		return fmt.Errorf("geetest captcha_id or captcha_key is not configured")
	}
	if payload.LotNumber == "" || payload.CaptchaOutput == "" || payload.PassToken == "" || payload.GenTime == "" {
		return fmt.Errorf("geetest payload is incomplete")
	}
	mac := hmac.New(sha256.New, []byte(captchaKey))
	mac.Write([]byte(payload.LotNumber))
	signToken := hex.EncodeToString(mac.Sum(nil))

	form := url.Values{
		"lot_number":     {payload.LotNumber},
		"captcha_output": {payload.CaptchaOutput},
		"pass_token":     {payload.PassToken},
		"gen_time":       {payload.GenTime},
		"sign_token":     {signToken},
	}
	endpoint := validateURL + "?captcha_id=" + url.QueryEscape(captchaID)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("create geetest validate request: %w", err)
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("call geetest validate: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("geetest validate returned HTTP %d", response.StatusCode)
	}
	var result struct {
		Result string `json:"result"`
		Reason string `json:"reason"`
	}
	if err := common.DecodeJson(io.LimitReader(response.Body, captchaResponseMaxBytes), &result); err != nil {
		return fmt.Errorf("decode geetest validate response: %w", err)
	}
	if result.Result != "success" {
		return fmt.Errorf("geetest validate rejected: %s", result.Reason)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Tencent Cloud captcha
// ---------------------------------------------------------------------------

type tencentPayload struct {
	Ticket  string `json:"ticket"`
	Randstr string `json:"randstr"`
}

type tencentCaptchaConfig struct {
	AppID        string
	AppSecretKey string
	// Optional Tencent Cloud API credentials. When both are set the ticket
	// is verified through DescribeCaptchaResult with TC3-HMAC-SHA256
	// signing; otherwise the legacy ticket/verify endpoint (which only
	// needs AppId + AppSecretKey) is used.
	SecretID  string
	SecretKey string
	APIHost   string // overridable in tests
	LegacyURL string // overridable in tests
}

func tencentConfigFromOptions() tencentCaptchaConfig {
	return tencentCaptchaConfig{
		AppID:        common.CaptchaOption("TencentCaptchaAppId"),
		AppSecretKey: common.CaptchaOption("TencentCaptchaAppSecretKey"),
		SecretID:     common.CaptchaOption("TencentCloudSecretId"),
		SecretKey:    common.CaptchaOption("TencentCloudSecretKey"),
		APIHost:      tencentCaptchaAPIHost,
		LegacyURL:    tencentCaptchaLegacyURL,
	}
}

func verifyTencentCaptcha(ctx context.Context, client *http.Client, cfg tencentCaptchaConfig, payload tencentPayload, clientIP string) error {
	if cfg.AppID == "" || cfg.AppSecretKey == "" {
		return fmt.Errorf("tencent captcha AppId or AppSecretKey is not configured")
	}
	if payload.Ticket == "" || payload.Randstr == "" {
		return fmt.Errorf("tencent captcha ticket or randstr is empty")
	}
	if strings.HasPrefix(payload.Ticket, "trerror") {
		// Disaster-recovery ticket generated when the client could not
		// reach Tencent; treat as a failed verification.
		return fmt.Errorf("tencent captcha returned a disaster-recovery ticket")
	}
	if cfg.SecretID != "" && cfg.SecretKey != "" {
		return verifyTencentDescribeCaptchaResult(ctx, client, cfg, payload, clientIP, time.Now())
	}
	return verifyTencentLegacy(ctx, client, cfg, payload, clientIP)
}

func verifyTencentLegacy(ctx context.Context, client *http.Client, cfg tencentCaptchaConfig, payload tencentPayload, clientIP string) error {
	query := url.Values{
		"aid":          {cfg.AppID},
		"AppSecretKey": {cfg.AppSecretKey},
		"Ticket":       {payload.Ticket},
		"Randstr":      {payload.Randstr},
		"UserIP":       {clientIP},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.LegacyURL+"?"+query.Encode(), nil)
	if err != nil {
		return fmt.Errorf("create tencent ticket verify request: %w", err)
	}
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("call tencent ticket verify: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("tencent ticket verify returned HTTP %d", response.StatusCode)
	}
	var result struct {
		Response string `json:"response"`
		ErrMsg   string `json:"err_msg"`
	}
	if err := common.DecodeJson(io.LimitReader(response.Body, captchaResponseMaxBytes), &result); err != nil {
		return fmt.Errorf("decode tencent ticket verify response: %w", err)
	}
	if result.Response != "1" {
		return fmt.Errorf("tencent ticket verify rejected: %s", result.ErrMsg)
	}
	return nil
}

func verifyTencentDescribeCaptchaResult(ctx context.Context, client *http.Client, cfg tencentCaptchaConfig, payload tencentPayload, clientIP string, now time.Time) error {
	appID, err := strconv.ParseUint(cfg.AppID, 10, 64)
	if err != nil {
		return fmt.Errorf("tencent captcha AppId must be numeric for DescribeCaptchaResult: %w", err)
	}
	body, err := common.Marshal(map[string]any{
		"CaptchaType":  9,
		"Ticket":       payload.Ticket,
		"UserIp":       clientIP,
		"Randstr":      payload.Randstr,
		"CaptchaAppId": appID,
		"AppSecretKey": cfg.AppSecretKey,
	})
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+cfg.APIHost+"/", bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("create DescribeCaptchaResult request: %w", err)
	}
	timestamp := now.Unix()
	request.Header.Set("Content-Type", "application/json; charset=utf-8")
	request.Header.Set("X-TC-Action", "DescribeCaptchaResult")
	request.Header.Set("X-TC-Version", tencentCaptchaAPIVersion)
	request.Header.Set("X-TC-Timestamp", strconv.FormatInt(timestamp, 10))
	request.Header.Set("Authorization", tencentTC3Authorization(cfg, body, timestamp))

	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("call DescribeCaptchaResult: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("DescribeCaptchaResult returned HTTP %d", response.StatusCode)
	}
	var result struct {
		Response struct {
			CaptchaCode int    `json:"CaptchaCode"`
			CaptchaMsg  string `json:"CaptchaMsg"`
			Error       *struct {
				Code    string `json:"Code"`
				Message string `json:"Message"`
			} `json:"Error"`
		} `json:"Response"`
	}
	if err := common.DecodeJson(io.LimitReader(response.Body, captchaResponseMaxBytes), &result); err != nil {
		return fmt.Errorf("decode DescribeCaptchaResult response: %w", err)
	}
	if result.Response.Error != nil {
		return fmt.Errorf("DescribeCaptchaResult error %s: %s", result.Response.Error.Code, result.Response.Error.Message)
	}
	if result.Response.CaptchaCode != 1 {
		return fmt.Errorf("DescribeCaptchaResult rejected with code %d: %s", result.Response.CaptchaCode, result.Response.CaptchaMsg)
	}
	return nil
}

// tencentTC3Authorization builds the TC3-HMAC-SHA256 Authorization header for
// the captcha service.
func tencentTC3Authorization(cfg tencentCaptchaConfig, body []byte, timestamp int64) string {
	const service = "captcha"
	date := time.Unix(timestamp, 0).UTC().Format("2006-01-02")
	payloadHash := sha256.Sum256(body)
	canonicalRequest := strings.Join([]string{
		http.MethodPost,
		"/",
		"",
		"content-type:application/json; charset=utf-8\nhost:" + cfg.APIHost + "\n",
		"content-type;host",
		hex.EncodeToString(payloadHash[:]),
	}, "\n")
	canonicalHash := sha256.Sum256([]byte(canonicalRequest))
	credentialScope := date + "/" + service + "/tc3_request"
	stringToSign := strings.Join([]string{
		"TC3-HMAC-SHA256",
		strconv.FormatInt(timestamp, 10),
		credentialScope,
		hex.EncodeToString(canonicalHash[:]),
	}, "\n")
	hmacSHA256 := func(key []byte, data string) []byte {
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(data))
		return mac.Sum(nil)
	}
	secretDate := hmacSHA256([]byte("TC3"+cfg.SecretKey), date)
	secretService := hmacSHA256(secretDate, service)
	secretSigning := hmacSHA256(secretService, "tc3_request")
	signature := hex.EncodeToString(hmacSHA256(secretSigning, stringToSign))
	return fmt.Sprintf(
		"TC3-HMAC-SHA256 Credential=%s/%s, SignedHeaders=content-type;host, Signature=%s",
		cfg.SecretID, credentialScope, signature)
}
