package billing_setting_test

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// This distribution ships no built-in model prices: every price comes from an
// explicit administrator configuration. Upstream merges must not silently
// restore the built-in expressions, while the expression engine (including
// the cc12h cache-write variable) stays available to administrator pricing.
func TestNoBuiltinBillingPrices(t *testing.T) {
	settings := config.GlobalConfig.Get("billing_setting").(*billing_setting.BillingSetting)
	saved := *settings
	savedRatios, savedPrices := ratio_setting.ModelRatio2JSONString(), ratio_setting.ModelPrice2JSONString()
	savedOptions := common.OptionMap
	t.Cleanup(func() {
		*settings, common.OptionMap = saved, savedOptions
		require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(savedRatios))
		require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(savedPrices))
	})
	common.OptionMap = map[string]string{"billing_setting.billing_mode": `{}`, "billing_setting.billing_expr": `{}`}
	require.NoError(t, config.GlobalConfig.LoadFromDB(common.OptionMap))
	require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(`{}`))
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{}`))

	for _, model := range []string{
		"gpt-image-2", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-6-astra",
		"deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro",
		constant.DeepSeekSearchModel, constant.DeepSeekFetchModel,
	} {
		_, ok := billing_setting.GetBuiltinBillingExpr(model)
		assert.False(t, ok, model)
		assert.Equal(t, billing_setting.BillingModeRatio, billing_setting.GetBillingMode(model), model)
		_, ok = billing_setting.GetBillingExpr(model)
		assert.False(t, ok, model)
	}
	assert.Empty(t, billing_setting.GetBillingExprCopy())
	assert.Empty(t, billing_setting.GetBillingModeCopy())

	// An administrator expression using the upstream cc12h variable prices
	// 12h cache writes at their own rate: the prompt caching guide example
	// of 4000 12h writes among 7000 cache writes.
	expression := `len <= 272000 ? tier("standard", p * 10 + c * 50 + cr * 1 + cc * 12.5 + cc12h * 25) : tier("long_context", p * 20 + c * 75 + cr * 2 + cc * 25 + cc12h * 50)`
	settings.BillingMode = map[string]string{"gpt-6-astra": billing_setting.BillingModeTieredExpr}
	settings.BillingExpr = map[string]string{"gpt-6-astra": expression}
	assert.Equal(t, billing_setting.BillingModeTieredExpr, billing_setting.GetBillingMode("gpt-6-astra"))
	actual, ok := billing_setting.GetBillingExpr("gpt-6-astra")
	require.True(t, ok)
	assert.Equal(t, expression, actual)

	usage := &dto.Usage{
		PromptTokens: 12000,
		PromptTokensDetails: dto.InputTokenDetails{
			CachedTokens:     4000,
			CacheWriteTokens: 7000,
			CacheWriteTokensDetails: &dto.CacheWriteTokenDetails{
				TTL30mTokens: 3000,
				TTL12hTokens: 4000,
			},
		},
	}
	params := service.BuildTieredTokenParams(usage, false, billingexpr.UsedVars(expression))
	result, err := billingexpr.ComputeTieredQuotaWithRequest(&billingexpr.BillingSnapshot{
		ExprString: expression, GroupRatio: 1, QuotaPerUnit: 500000,
	}, params, billingexpr.RequestInput{Body: []byte(`{}`)})
	require.NoError(t, err)
	assert.Equal(t, 75750, result.ActualQuotaAfterGroup)
}
