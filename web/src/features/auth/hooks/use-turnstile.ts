/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import i18next from 'i18next'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'

import type { CaptchaProvider } from '@/components/captcha'
import { useStatus } from '@/hooks/use-status'

/**
 * Hook for managing Turnstile verification
 */
export function useTurnstile() {
  const { status, loading } = useStatus()
  const [turnstileToken, setTurnstileToken] = useState('')
  const [turnstileWidgetKey, setTurnstileWidgetKey] = useState(0)

  const captchaProvider = (status?.captcha_provider ||
    (status?.turnstile_check ? 'turnstile' : 'off')) as CaptchaProvider
  const geetestCaptchaId = status?.geetest_captcha_id || ''
  const tencentCaptchaAppId = status?.tencent_captcha_app_id || ''
  const turnstileSiteKey = status?.turnstile_site_key || ''
  const isCaptchaEnabled =
    captchaProvider === 'image' ||
    (captchaProvider === 'turnstile' && !!turnstileSiteKey) ||
    (captchaProvider === 'geetest' && !!geetestCaptchaId) ||
    (captchaProvider === 'tencent' && !!tencentCaptchaAppId)
  const isTurnstileEnabled = isCaptchaEnabled
  const turnstileReady =
    !loading && (!isTurnstileEnabled || Boolean(turnstileToken))

  const resetTurnstile = useCallback(() => {
    setTurnstileToken('')
    setTurnstileWidgetKey((current) => current + 1)
  }, [])

  /**
   * Validate if turnstile is ready when required
   */
  const validateTurnstile = (): boolean => {
    if (isTurnstileEnabled && !turnstileToken) {
      toast.info(
        i18next.t('Please wait a moment, human check is initializing...')
      )
      return false
    }
    return true
  }

  return {
    captchaProvider,
    isCaptchaEnabled,
    geetestCaptchaId,
    tencentCaptchaAppId,
    isTurnstileEnabled,
    turnstileSiteKey,
    turnstileToken,
    turnstileWidgetKey,
    turnstileReady,
    setTurnstileToken,
    resetTurnstile,
    validateTurnstile,
  }
}
