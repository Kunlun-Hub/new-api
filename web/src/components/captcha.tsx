/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of
the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Turnstile } from '@/components/turnstile'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { api } from '@/lib/api'

export type CaptchaProvider =
  | 'off'
  | 'image'
  | 'geetest'
  | 'turnstile'
  | 'tencent'

interface CaptchaWidgetProps {
  provider: CaptchaProvider
  /** Turnstile site key */
  siteKey?: string
  geetestCaptchaId?: string
  tencentCaptchaAppId?: string
  action: string
  onVerify: (token: string) => void
  onExpire?: () => void
  className?: string
}

declare global {
  interface Window {
    initGeetest4?: (
      config: Record<string, unknown>,
      callback: (captcha: GeetestCaptcha) => void
    ) => void
    TencentCaptcha?: new (
      appId: string,
      callback: (result: TencentCaptchaResult) => void,
      options?: Record<string, unknown>
    ) => { show: () => void; destroy?: () => void }
  }
}

interface GeetestCaptcha {
  appendTo: (element: HTMLElement) => void
  onSuccess: (callback: () => void) => void
  onError?: (callback: () => void) => void
  getValidate: () => Record<string, string> | false
  destroy?: () => void
}

interface TencentCaptchaResult {
  ret: number
  ticket?: string
  randstr?: string
}

function loadScript(id: string, src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`#${id}`)
    if (existing) {
      if (existing.dataset.loaded === 'true') {
        resolve()
        return
      }
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener('error', () => reject(new Error(src)), {
        once: true,
      })
      return
    }
    const script = document.createElement('script')
    script.id = id
    script.src = src
    script.async = true
    script.addEventListener(
      'load',
      () => {
        script.dataset.loaded = 'true'
        resolve()
      },
      { once: true }
    )
    script.addEventListener('error', () => reject(new Error(src)), {
      once: true,
    })
    document.head.appendChild(script)
  })
}

function ImageCaptcha(props: CaptchaWidgetProps) {
  const { t } = useTranslation()
  const [challengeId, setChallengeId] = useState('')
  const [image, setImage] = useState('')
  const [answer, setAnswer] = useState('')
  const callbacksRef = useRef(props)
  callbacksRef.current = props

  const refresh = useCallback(async () => {
    setAnswer('')
    callbacksRef.current.onExpire?.()
    try {
      const res = await api.get('/api/captcha/image')
      const data = res.data?.data as { id?: string; image?: string } | undefined
      if (res.data?.success && data?.id && data?.image) {
        setChallengeId(data.id)
        setImage(data.image)
      } else {
        setChallengeId('')
        setImage('')
      }
    } catch {
      setChallengeId('')
      setImage('')
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleAnswerChange = (value: string) => {
    setAnswer(value)
    if (challengeId && value.trim()) {
      props.onVerify(JSON.stringify({ id: challengeId, answer: value.trim() }))
    } else {
      props.onExpire?.()
    }
  }

  return (
    <div className='flex items-center gap-2'>
      {image ? (
        <img
          src={image}
          alt={t('Captcha image')}
          className='h-12 w-[144px] rounded-md border'
        />
      ) : (
        <div className='bg-muted h-12 w-[144px] rounded-md border' />
      )}
      <Input
        value={answer}
        onChange={(event) => handleAnswerChange(event.target.value)}
        placeholder={t('Enter the captcha code')}
        aria-label={t('Enter the captcha code')}
        autoComplete='off'
        className='w-36'
      />
      <Button
        type='button'
        variant='outline'
        size='icon'
        onClick={() => void refresh()}
        aria-label={t('Refresh captcha')}
      >
        <RefreshCw aria-hidden='true' />
      </Button>
    </div>
  )
}

function GeetestCaptchaWidget(props: CaptchaWidgetProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const callbacksRef = useRef(props)
  callbacksRef.current = props
  const captchaId = props.geetestCaptchaId ?? ''

  useEffect(() => {
    let cancelled = false
    let captcha: GeetestCaptcha | undefined
    loadScript('geetest-v4', 'https://static.geetest.com/v4/gt4.js')
      .then(() => {
        if (cancelled || !window.initGeetest4 || !containerRef.current) return
        window.initGeetest4(
          { captchaId, product: 'float', language: 'zho' },
          (instance) => {
            if (cancelled || !containerRef.current) return
            captcha = instance
            instance.appendTo(containerRef.current)
            instance.onSuccess(() => {
              const result = instance.getValidate()
              if (result) {
                callbacksRef.current.onVerify(JSON.stringify(result))
              }
            })
            instance.onError?.(() => callbacksRef.current.onExpire?.())
          }
        )
      })
      .catch(() => callbacksRef.current.onExpire?.())
    return () => {
      cancelled = true
      captcha?.destroy?.()
    }
  }, [captchaId])

  return <div ref={containerRef} className={props.className} />
}

function TencentCaptchaWidget(props: CaptchaWidgetProps) {
  const { t } = useTranslation()
  const [verified, setVerified] = useState(false)
  const appId = props.tencentCaptchaAppId ?? ''

  const open = async () => {
    try {
      await loadScript(
        'tencent-captcha',
        'https://turing.captcha.qcloud.com/TJCaptcha.js'
      )
      if (!window.TencentCaptcha) {
        props.onExpire?.()
        return
      }
      const captcha = new window.TencentCaptcha(appId, (result) => {
        if (result.ret === 0 && result.ticket && result.randstr) {
          setVerified(true)
          props.onVerify(
            JSON.stringify({ ticket: result.ticket, randstr: result.randstr })
          )
        } else {
          setVerified(false)
          props.onExpire?.()
        }
      })
      captcha.show()
    } catch {
      props.onExpire?.()
    }
  }

  return (
    <Button type='button' variant='outline' onClick={() => void open()}>
      {verified ? t('Security verification passed') : t('Click to verify')}
    </Button>
  )
}

/**
 * Provider-dispatching human-verification widget. The token handed to
 * onVerify is opaque: a raw Turnstile token, or a JSON payload for the
 * image / GeeTest / Tencent providers (see middleware/captcha.go).
 */
export function CaptchaWidget(props: CaptchaWidgetProps) {
  switch (props.provider) {
    case 'image':
      return <ImageCaptcha {...props} />
    case 'geetest':
      return <GeetestCaptchaWidget {...props} />
    case 'tencent':
      return <TencentCaptchaWidget {...props} />
    case 'turnstile':
      return (
        <Turnstile
          siteKey={props.siteKey ?? ''}
          action={props.action}
          onVerify={props.onVerify}
          onExpire={props.onExpire}
          className={props.className}
        />
      )
    default:
      return null
  }
}
