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
import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import * as z from 'zod'

import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import { SettingsForm } from '../components/settings-form-layout'
import { SettingsPageFormActions } from '../components/settings-page-context'
import { SettingsSection } from '../components/settings-section'
import { useUpdateOption } from '../hooks/use-update-option'

const botProtectionSchema = z.object({
  CaptchaProvider: z.enum(['off', 'image', 'geetest', 'turnstile', 'tencent']),
  TurnstileCheckEnabled: z.boolean(),
  TurnstileSiteKey: z.string().optional(),
  TurnstileSecretKey: z.string().optional(),
  GeetestCaptchaId: z.string().optional(),
  GeetestCaptchaKey: z.string().optional(),
  TencentCaptchaAppId: z.string().optional(),
  TencentCaptchaAppSecretKey: z.string().optional(),
  TencentCloudSecretId: z.string().optional(),
  TencentCloudSecretKey: z.string().optional(),
})

type BotProtectionFormValues = z.infer<typeof botProtectionSchema>

type BotProtectionSectionProps = {
  defaultValues: BotProtectionFormValues
}

export function BotProtectionSection(props: BotProtectionSectionProps) {
  const { t } = useTranslation()
  const updateOption = useUpdateOption()
  const defaultValues = props.defaultValues

  const form = useForm<BotProtectionFormValues>({
    resolver: zodResolver(botProtectionSchema),
    defaultValues,
  })

  useEffect(() => {
    form.reset(defaultValues)
  }, [defaultValues, form])

  const provider = form.watch('CaptchaProvider')

  const onSubmit = async (data: BotProtectionFormValues) => {
    const updates = Object.entries(data).filter(
      ([key, value]) =>
        key !== 'CaptchaProvider' &&
        key !== 'TurnstileCheckEnabled' &&
        value !== defaultValues[key as keyof BotProtectionFormValues]
    )
    // Keys first, then the provider (the backend validates that the chosen
    // provider is configured), then the legacy enable switch kept in sync.
    const orderedUpdates: [string, string | boolean][] = updates.map(
      ([key, value]) => [key, value ?? '']
    )
    if (data.CaptchaProvider !== defaultValues.CaptchaProvider) {
      orderedUpdates.push(['CaptchaProvider', data.CaptchaProvider])
    }
    const legacyEnabled = data.CaptchaProvider !== 'off'
    if (legacyEnabled !== defaultValues.TurnstileCheckEnabled) {
      orderedUpdates.push(['TurnstileCheckEnabled', legacyEnabled])
    }

    for (const [key, value] of orderedUpdates) {
      await updateOption.mutateAsync({ key, value })
    }
  }

  const textField = (
    name: keyof BotProtectionFormValues,
    label: string,
    placeholder: string,
    secret = false
  ) => (
    <FormField
      control={form.control}
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{t(label)}</FormLabel>
          <FormControl>
            <Input
              type={secret ? 'password' : undefined}
              placeholder={t(placeholder)}
              autoComplete={secret ? 'new-password' : 'off'}
              {...field}
              value={typeof field.value === 'string' ? field.value : ''}
            />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  )

  return (
    <SettingsSection title={t('Bot Protection')}>
      <Form {...form}>
        <SettingsForm onSubmit={form.handleSubmit(onSubmit)} autoComplete='off'>
          <SettingsPageFormActions
            onSave={form.handleSubmit(onSubmit)}
            isSaving={updateOption.isPending}
          />
          <FormField
            control={form.control}
            name='CaptchaProvider'
            render={({ field }) => (
              <FormItem className='lg:col-span-2'>
                <FormLabel>{t('Human verification provider')}</FormLabel>
                <FormDescription>
                  {t(
                    'Protect login, registration, password reset and check-in from bots'
                  )}
                </FormDescription>
                <FormControl>
                  <Select
                    items={[
                      { value: 'off', label: t('Disabled') },
                      { value: 'image', label: t('Built-in image captcha') },
                      { value: 'geetest', label: t('GeeTest') },
                      {
                        value: 'turnstile',
                        label: t('Cloudflare Turnstile'),
                      },
                      { value: 'tencent', label: t('Tencent Cloud Captcha') },
                    ]}
                    value={field.value}
                    onValueChange={field.onChange}
                  >
                    <SelectTrigger className='w-full sm:max-w-sm'>
                      <SelectValue
                        placeholder={t('Select a verification provider')}
                      />
                    </SelectTrigger>
                    <SelectContent alignItemWithTrigger={false}>
                      <SelectGroup>
                        <SelectItem value='off'>{t('Disabled')}</SelectItem>
                        <SelectItem value='image'>
                          {t('Built-in image captcha')}
                        </SelectItem>
                        <SelectItem value='geetest'>{t('GeeTest')}</SelectItem>
                        <SelectItem value='turnstile'>
                          {t('Cloudflare Turnstile')}
                        </SelectItem>
                        <SelectItem value='tencent'>
                          {t('Tencent Cloud Captcha')}
                        </SelectItem>
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          {provider === 'turnstile' && (
            <>
              {textField(
                'TurnstileSiteKey',
                'Site Key',
                'Your Turnstile site key'
              )}
              {textField(
                'TurnstileSecretKey',
                'Secret Key',
                'Your Turnstile secret key',
                true
              )}
            </>
          )}

          {provider === 'geetest' && (
            <>
              {textField(
                'GeetestCaptchaId',
                'GeeTest Captcha ID',
                'Your GeeTest captcha_id'
              )}
              {textField(
                'GeetestCaptchaKey',
                'GeeTest Captcha Key',
                'Your GeeTest captcha_key',
                true
              )}
            </>
          )}

          {provider === 'tencent' && (
            <>
              {textField(
                'TencentCaptchaAppId',
                'Tencent Captcha AppId',
                'Your Tencent Cloud CaptchaAppId'
              )}
              {textField(
                'TencentCaptchaAppSecretKey',
                'Tencent Captcha AppSecretKey',
                'Your Tencent Cloud AppSecretKey',
                true
              )}
              {textField(
                'TencentCloudSecretId',
                'Tencent Cloud SecretId (optional)',
                'Optional: enables DescribeCaptchaResult verification',
                true
              )}
              {textField(
                'TencentCloudSecretKey',
                'Tencent Cloud SecretKey (optional)',
                'Optional: enables DescribeCaptchaResult verification',
                true
              )}
            </>
          )}
        </SettingsForm>
      </Form>
    </SettingsSection>
  )
}
