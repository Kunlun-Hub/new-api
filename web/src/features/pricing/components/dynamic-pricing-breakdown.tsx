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
import { Tag as TagIcon } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { StaticDataTable } from '@/components/data-table'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { useSystemConfigStore } from '@/stores/system-config-store'

import {
  BILLING_PRICING_VARS,
  MATCH_CONTAINS,
  MATCH_EQ,
  MATCH_EXISTS,
  MATCH_GTE,
  MATCH_LT,
  MATCH_RANGE,
  SOURCE_TIME,
  parseTiersFromExpr,
  requestRuleGroupsFromTrace,
  splitBillingExprAndRequestRules,
  tryParseRequestRuleExpr,
  type ParsedTaskTier,
  type ParsedTier,
  type RequestCondition,
  type RequestRuleGroup,
  type RequestRuleTrace,
  type TierCondition,
} from '../lib/billing-expr'
import { formatBillingCondition } from '../lib/billing-expression/condition-display'
import { compileBillingExpression } from '../lib/billing-expression/parser'
import { isBreakdownTierMatched } from '../lib/breakdown-tier-match'
import {
  getCachePriceLabels,
  getTierCachePricingMode,
} from '../lib/cache-pricing'
import {
  formatTaskUsageUnitPrice,
  type DynamicPriceLabelKind,
  type DynamicPriceOptions,
} from '../lib/dynamic-price'
import { stripTrailingZeros } from '../lib/price'
import { getTaskPricingDisplayTiers } from '../lib/task-matrix-display'
import {
  taskPriceLabel,
  taskUsageUnitLabel,
  taskTierConditions,
  pricingDisplayFallbackKey,
} from '../lib/task-price-display'
import type { BillingUsageSchema, BillingUsageUnit } from '../types'

type DynamicPricingBreakdownProps = {
  modelName?: string
  billingExpr: string | null | undefined
  /**
   * Label of the tier that fired for the current request. When provided,
   * the corresponding row is highlighted and tagged as "Matched". Used by
   * the usage-log details dialog to show which tier the engine selected.
   */
  matchedTierLabel?: string | null
  matchedBillingUnit?: 'token' | 'request'
  matchedFixedPrice?: number
  /** Request-rule traces emitted by the settlement run. */
  requestRules?: RequestRuleTrace[] | null
  /**
   * Hide cache-pricing columns regardless of the per-tier values. The log
   * details dialog passes this when the actual request did not consume any
   * cache tokens, so users only see pricing rows that were relevant to the
   * call they are inspecting. Defaults to false (show all configured prices).
   */
  hideCacheColumns?: boolean
  /**
   * Dense rendering for the usage-log details dialog: drops the colored
   * icon header and uses the dialog's small text sizes. Defaults to false.
   */
  compact?: boolean
  /**
   * Public model-detail rendering. Drops the inner table heading, renders the
   * matrix as a full-bleed table and describes each row by its token threshold
   * like the reference site: the base tier stays in the group table and the
   * remaining rows carry an `Input Token > N` condition. Defaults to false.
   */
  detailTierTable?: boolean
  /**
   * Token-group ratio applied to the displayed tier prices, mirroring the
   * group selector of the reference detail card. Defaults to 1.
   */
  groupRatioMultiplier?: number
  usageSchema?: BillingUsageSchema
  taskPriceOptions?: Pick<
    DynamicPriceOptions,
    'showRechargePrice' | 'priceRate' | 'usdExchangeRate'
  >
  /**
   * Settlement usage facts from the consume log. Used to highlight the
   * expanded matrix display row when the engine label no longer matches
   * any synthesized combination label.
   */
  usageFacts?: Record<string, string | number>
}

type BreakdownTier = ParsedTier | ParsedTaskTier

type BreakdownPriceField = {
  id: string
  label: string
  labelKind: DynamicPriceLabelKind
  unit: BillingUsageUnit | 'request' | 'token' | 'image'
  unitLabel?: string | Record<string, string>
  showTokenUnit?: boolean
  showZero?: boolean
  value: (tier: BreakdownTier) => number
}

function breakdownPriceFieldLabel(
  field: BreakdownPriceField,
  t: (key: string) => string
): ReactNode {
  if (field.labelKind === 'schema') {
    return <span className='break-words whitespace-normal'>{field.label}</span>
  }
  return field.showTokenUnit
    ? `${t(field.label)} / ${t('1M token')}`
    : t(field.label)
}

const VAR_LABELS: Record<string, string> = {
  p: 'Input',
  c: 'Output',
  len: 'Input Token',
}
const OP_LABELS: Record<string, string> = {
  '<': '<',
  '<=': '≤',
  '>': '>',
  '>=': '≥',
}
const TIME_FUNC_LABELS: Record<string, string> = {
  hour: 'Hour',
  minute: 'Minute',
  weekday: 'Weekday',
  month: 'Month',
  day: 'Day',
}

function formatTokenHint(value: string | number): string {
  const n = Number(value)
  if (!Number.isFinite(n) || n === 0) return ''
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}K`
  }
  return String(n)
}

function formatConditionSummary(
  conditions: TierCondition[],
  t: (key: string) => string
): string {
  return conditions
    .map((c) => {
      const varLabel = t(VAR_LABELS[c.var] || c.var)
      const hint = formatTokenHint(c.value)
      return `${varLabel} ${OP_LABELS[c.op] || c.op} ${hint || c.value}`
    })
    .filter(Boolean)
    .join(' && ')
}

function isTaskBreakdownTier(tier: BreakdownTier): tier is ParsedTaskTier {
  return 'unitPrices' in tier
}

/** Token-count variables that can bound a tier (`len` = input length). */
const TIER_BOUND_VARS = new Set(['len', 'p', 'c'])

type TierBound = {
  variable: string
  value: number
  /** `>` / `>=` for lower bounds, `<` / `<=` for upper bounds. */
  operator: string
}

function readTierBounds(conditions: TierCondition[]): {
  min: TierBound | null
  max: TierBound | null
} {
  let min: TierBound | null = null
  let max: TierBound | null = null
  for (const condition of conditions) {
    if (!TIER_BOUND_VARS.has(condition.var)) continue
    if (condition.op === '>' || condition.op === '>=') {
      if (!min || condition.value > min.value) {
        min = {
          variable: condition.var,
          value: condition.value,
          operator: condition.op,
        }
      }
      continue
    }
    if (condition.op === '<' || condition.op === '<=') {
      if (!max || condition.value < max.value) {
        max = {
          variable: condition.var,
          value: condition.value,
          operator: condition.op,
        }
      }
    }
  }
  return { min, max }
}

export type DetailTierRow = {
  tier: BreakdownTier
  condition: string
}

/**
 * Rows for the public detail card, shaped like the reference site: the tier
 * that covers the smallest input (the base tier) is left out because its
 * prices already appear in the available-groups table, and every remaining
 * row is described by its token threshold (`Input Token > 200K, ≤ 256K`).
 */
function buildDetailTierRows(
  tiers: BreakdownTier[],
  t: (key: string) => string
): DetailTierRow[] | null {
  if (tiers.length < 2) return null
  if (tiers.some(isTaskBreakdownTier)) return null

  const bounds = tiers.map((tier) =>
    readTierBounds((tier as ParsedTier).conditions || [])
  )
  const variables = new Set<string>()
  for (const bound of bounds) {
    if (bound.min) variables.add(bound.min.variable)
    if (bound.max) variables.add(bound.max.variable)
  }
  if (variables.size > 1) return null
  const variable = [...variables][0] || 'len'
  const variableLabel = t(VAR_LABELS[variable] || variable)

  const rows: DetailTierRow[] = []
  let previousMax: TierBound | null = null
  let baseSkipped = false
  for (const [index, tier] of tiers.entries()) {
    const { min, max } = bounds[index]
    let lower = min
    if (!lower && previousMax) {
      lower = {
        variable,
        value: previousMax.value,
        operator: previousMax.operator === '<' ? '>=' : '>',
      }
    }
    if (!lower) {
      if (baseSkipped) return null
      baseSkipped = true
      previousMax = max ?? previousMax
      continue
    }
    const parts = [
      `${variableLabel} ${OP_LABELS[lower.operator] || lower.operator} ${
        formatTokenHint(lower.value) || String(lower.value)
      }`,
    ]
    if (max) {
      parts.push(
        `${max.operator === '<' ? '<' : '≤'} ${
          formatTokenHint(max.value) || String(max.value)
        }`
      )
    }
    rows.push({ tier, condition: parts.join(', ') })
    previousMax = max ?? previousMax
  }
  return rows.length > 0 ? rows : null
}

function formatBreakdownConditionSummary(
  tier: BreakdownTier,
  t: (key: string) => string,
  schema: BillingUsageSchema | undefined,
  language: string,
  tierCount: number
): string {
  if (!isTaskBreakdownTier(tier)) {
    if (tier.conditionText) {
      return (
        formatBillingCondition(tier.conditionText, t, language) ??
        t(tier.conditionText)
      )
    }
    return formatConditionSummary(tier.conditions, t)
  }
  return (
    taskTierConditions(tier, schema, language, t) ||
    t(tierCount > 1 ? 'Other cases' : 'All requests')
  )
}

function formatBreakdownPrice(
  value: number,
  field: BreakdownPriceField,
  symbol: string,
  rate: number,
  t: (key: string) => string,
  taskPriceOptions: DynamicPricingBreakdownProps['taskPriceOptions'],
  language: string
): string {
  const amount =
    field.labelKind === 'schema' ||
    field.unit === 'request' ||
    field.unit === 'image'
      ? formatTaskUsageUnitPrice(value, { tokenUnit: 'M', ...taskPriceOptions })
      : `${symbol}${stripTrailingZeros((value * rate).toFixed(4))}`
  if (field.unit === 'second') return `${amount}/${t('s')}`
  if (field.unit === 'count') {
    return `${amount}/${taskUsageUnitLabel(field, language, t('unit'))}`
  }
  if (field.unit === 'credit') return `${amount}/${t('credit')}`
  if (field.unit === 'token' && field.labelKind === 'schema') {
    return `${amount}/${t('1M token')}`
  }
  if (field.unit === 'request') return `${amount}/${t('request')}`
  if (field.unit === 'image') return `${amount}/${t('image')}`
  return amount
}

function describeCondition(
  cond: RequestCondition,
  t: (key: string) => string
): string {
  if (cond.source === SOURCE_TIME) {
    const fn = t(TIME_FUNC_LABELS[cond.timeFunc] || cond.timeFunc)
    const tz = cond.timezone || 'UTC'
    if (cond.mode === MATCH_RANGE) {
      return `${fn} ${cond.rangeStart}:00~${cond.rangeEnd}:00 (${tz})`
    }
    const opMap: Record<string, string> = {
      [MATCH_EQ]: '=',
      [MATCH_GTE]: '≥',
      [MATCH_LT]: '<',
    }
    return `${fn} ${opMap[cond.mode] || '='} ${cond.value} (${tz})`
  }
  const src = cond.source === 'header' ? t('Header') : t('Body param')
  const path = cond.path || ''
  if (cond.mode === MATCH_EXISTS) return `${src} ${path} ${t('Exists')}`
  if (cond.mode === MATCH_CONTAINS) {
    return `${src} ${path} ${t('Contains')} "${cond.value}"`
  }
  const opMap: Record<string, string> = {
    eq: '=',
    gt: '>',
    gte: '≥',
    lt: '<',
    lte: '≤',
  }
  return `${src} ${path} ${opMap[cond.mode] || '='} ${cond.value}`
}

function describeGroup(
  group: RequestRuleGroup,
  t: (key: string) => string,
  locale: string
): string {
  if (group.conditionText) {
    const formatted = formatBillingCondition(group.conditionText, t, locale)
    if (formatted) return formatted
  }
  const description = (group.conditions || [])
    .map((condition) => describeCondition(condition, t))
    .join(' && ')
  return description || group.conditionText || ''
}

function nextOccurrenceKey(
  baseKey: string,
  occurrences: Map<string, number>
): string {
  const occurrence = occurrences.get(baseKey) || 0
  occurrences.set(baseKey, occurrence + 1)
  return `${baseKey}:${occurrence}`
}

export function DynamicPricingBreakdown({
  modelName,
  billingExpr,
  matchedTierLabel,
  matchedBillingUnit,
  matchedFixedPrice,
  requestRules,
  hideCacheColumns = false,
  compact = false,
  detailTierTable = false,
  groupRatioMultiplier = 1,
  usageSchema,
  taskPriceOptions,
  usageFacts,
}: DynamicPricingBreakdownProps) {
  const { t, i18n } = useTranslation()
  const expr = billingExpr || ''
  const currency = useSystemConfigStore((s) => s.config.currency)

  const { symbol, rate } = useMemo(() => {
    if (currency.quotaDisplayType === 'CNY') {
      return { symbol: '¥', rate: currency.usdExchangeRate || 7 }
    }
    if (currency.quotaDisplayType === 'CUSTOM') {
      return {
        symbol: currency.customCurrencySymbol || '¤',
        rate: currency.customCurrencyExchangeRate || 1,
      }
    }
    return { symbol: '$', rate: 1 }
  }, [currency])

  const { tiers, ruleGroups } = useMemo(() => {
    const split = splitBillingExprAndRequestRules(expr)
    const parsedTiers = usageSchema
      ? getTaskPricingDisplayTiers(split.billingExpr, usageSchema)
      : parseTiersFromExpr(split.billingExpr)
    let parsedRules =
      requestRules != null
        ? requestRuleGroupsFromTrace(requestRules)
        : tryParseRequestRuleExpr(split.requestRuleExpr || '')
    if (!parsedRules && requestRules == null) {
      const compiled = compileBillingExpression(expr)
      if (compiled.status === 'ready') {
        parsedRules = requestRuleGroupsFromTrace(
          compiled.requestRules.map((rule) => ({
            cond: expr.slice(rule.condition.start, rule.condition.end),
            multiplier: rule.multiplier,
            matched: false,
          }))
        )
      }
    }
    return {
      tiers: parsedTiers,
      ruleGroups: parsedRules || [],
    }
  }, [expr, usageSchema, requestRules])

  const hasTiers = tiers.length > 0
  const hasRules = ruleGroups.length > 0

  if (!expr) return null

  if (!hasTiers) {
    return (
      <section className={cn('min-w-0', !compact && 'py-4')}>
        {!compact && (
          <div className='mb-3 flex items-center gap-2'>
            <span className='inline-flex size-6 items-center justify-center rounded-lg bg-amber-100 text-amber-700 shadow-sm dark:bg-amber-500/20 dark:text-amber-300'>
              <TagIcon className='size-3.5' />
            </span>
            <div>
              <div className='text-foreground text-base font-medium'>
                {t('Special billing expression')}
              </div>
              <div className='text-muted-foreground text-xs'>
                {t(pricingDisplayFallbackKey(expr, usageSchema))}
              </div>
            </div>
          </div>
        )}
        <div className='text-muted-foreground mb-1 text-[10px] font-medium tracking-wider uppercase'>
          {t('Raw expression')}
        </div>
        <code className='text-muted-foreground block text-xs break-all'>
          {expr}
        </code>
      </section>
    )
  }

  let tierColumnHeader = t('Tier')
  if (usageSchema) tierColumnHeader = t('Applicable conditions')
  else if (compact || detailTierTable) {
    tierColumnHeader = t('Effective condition')
  }

  const detailRows =
    detailTierTable && !usageSchema ? buildDetailTierRows(tiers, t) : null
  const useDetailTierTable = detailRows !== null
  const displayedTiers = detailRows ? detailRows.map((row) => row.tier) : tiers

  const visiblePriceFields: BreakdownPriceField[] = (() => {
    if (!hasTiers) return []
    if (usageSchema) {
      const fields: BreakdownPriceField[] = Object.entries(usageSchema)
        .filter(
          ([field, definition]) =>
            definition.type === 'number' &&
            Boolean(definition.unit) &&
            displayedTiers.some(
              (tier) =>
                isTaskBreakdownTier(tier) &&
                Number(tier.unitPrices[field] || 0) > 0
            )
        )
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([field, definition]) => ({
          id: field,
          label: taskPriceLabel(definition.description, field, i18n.language),
          labelKind: 'schema' as const,
          unit: definition.unit as BillingUsageUnit,
          unitLabel: definition.unitLabel,
          value: (tier: BreakdownTier) =>
            isTaskBreakdownTier(tier) ? Number(tier.unitPrices[field] || 0) : 0,
        }))
      if (
        displayedTiers.some(
          (tier) => isTaskBreakdownTier(tier) && tier.constant > 0
        )
      ) {
        fields.push({
          id: 'constant',
          label: 'Additional charge',
          labelKind: 'i18n',
          unit: 'request',
          value: (tier: BreakdownTier) =>
            isTaskBreakdownTier(tier) ? tier.constant : 0,
        })
      }
      return fields
    }
    const cacheMode = getTierCachePricingMode(
      tiers.filter((tier): tier is ParsedTier => !isTaskBreakdownTier(tier)),
      modelName
    )
    const fields: BreakdownPriceField[] = BILLING_PRICING_VARS.filter(
      (variable) => {
        if (hideCacheColumns && variable.group === 'cache') return false
        return displayedTiers.some(
          (tier) =>
            !isTaskBreakdownTier(tier) &&
            typeof tier[variable.field as keyof ParsedTier] === 'number'
        )
      }
    ).map((variable, index) => ({
      id: variable.field ?? `price-${index}`,
      label:
        compact && (variable.key === 'p' || variable.key === 'c')
          ? getCachePriceLabels(variable, cacheMode).label
          : getCachePriceLabels(variable, cacheMode).shortLabel,
      labelKind: 'i18n' as const,
      unit: 'token',
      showZero: true,
      value: (tier: BreakdownTier) =>
        isTaskBreakdownTier(tier)
          ? Number.NaN
          : Number(tier[variable.field as keyof ParsedTier]),
    }))
    // The reference labels the standard cache-write column `(5m)` as soon as
    // the model also bills a 1h cache write.
    const hasCacheWrite1h = fields.some(
      (field) => field.id === 'cacheCreate1hPrice'
    )
    if (hasCacheWrite1h) {
      for (const field of fields) {
        if (field.id === 'cacheCreatePrice') field.label = 'Cache Write (5m)'
      }
    }
    if (
      displayedTiers.some(
        (tier) => !isTaskBreakdownTier(tier) && tier.billingUnit === 'request'
      )
    ) {
      for (const field of fields) field.showTokenUnit = true
      fields.push({
        id: 'fixedPrice',
        label: displayedTiers.some(
          (tier) => !isTaskBreakdownTier(tier) && tier.imageCount
        )
          ? 'Price per image'
          : 'Price per request',
        labelKind: 'i18n',
        unit: displayedTiers.some(
          (tier) => !isTaskBreakdownTier(tier) && tier.imageCount
        )
          ? 'image'
          : 'request',
        value: (tier) =>
          !isTaskBreakdownTier(tier) && tier.billingUnit === 'request'
            ? Number(tier.fixedPrice)
            : Number.NaN,
      })
    }
    return fields
  })()
  const mobileTierKeyOccurrences = new Map<string, number>()
  const requestRuleKeyOccurrences = new Map<string, number>()
  const detailConditionByTier = new Map<BreakdownTier, string>(
    (detailRows || []).map((row) => [row.tier, row.condition])
  )
  const groupTaskPriceOptions = { ...taskPriceOptions, groupRatioMultiplier }

  const priceValue = (field: BreakdownPriceField, tier: BreakdownTier) => {
    const value = field.value(tier)
    if (field.labelKind === 'i18n' && field.unit === 'token') {
      return value * groupRatioMultiplier
    }
    return value
  }

  let tierTableClassName = 'text-sm'
  if (useDetailTierTable) {
    tierTableClassName =
      'text-sm [&_tbody>tr]:h-auto! [&_th]:text-xs! [&_th_*]:text-xs! [&_td]:font-normal!'
  } else if (compact) {
    tierTableClassName =
      '[&_td]:text-xs [&_td_*]:text-xs [&_th]:text-xs [&_th_*]:text-xs'
  }

  return (
    <section
      className={cn(
        'min-w-0',
        !compact && 'py-3 sm:py-4',
        detailTierTable && !useDetailTierTable && 'p-4 md:p-6'
      )}
    >
      {!compact && !usageSchema && !useDetailTierTable && (
        <div className='mb-3 flex items-start gap-2 sm:mb-4'>
          <span className='mt-0.5 inline-flex size-6 items-center justify-center rounded-lg bg-amber-100 text-amber-700 shadow-sm dark:bg-amber-500/20 dark:text-amber-300'>
            <TagIcon className='size-3.5' />
          </span>
          <div>
            <div className='text-foreground text-base font-medium'>
              {t('Dynamic Pricing')}
            </div>
            <div className='text-muted-foreground text-xs'>
              {t('Prices vary by usage tier and request conditions')}
            </div>
          </div>
        </div>
      )}

      {hasTiers && (
        <div className={cn(compact ? cn(hasRules && 'mb-2') : 'mb-3 sm:mb-4')}>
          {!usageSchema && !useDetailTierTable && (
            <div
              className={
                compact
                  ? 'text-muted-foreground mb-1.5 text-xs font-medium'
                  : 'text-foreground mb-2 text-sm font-semibold'
              }
            >
              {t('Tiered price table')}
            </div>
          )}
          {!useDetailTierTable && (
            <div className='space-y-1.5 sm:hidden'>
              {tiers.map((tier) => {
                const condSummary = formatBreakdownConditionSummary(
                  tier,
                  t,
                  usageSchema,
                  i18n.language,
                  tiers.length
                )
                const isMatched = isBreakdownTierMatched(
                  tier,
                  tiers,
                  matchedTierLabel,
                  usageFacts,
                  matchedBillingUnit,
                  matchedFixedPrice
                )
                const rowKey = nextOccurrenceKey(
                  JSON.stringify(tier),
                  mobileTierKeyOccurrences
                )
                return (
                  <div
                    key={`tier-mobile-${rowKey}`}
                    className={cn(
                      'rounded-md border p-2',
                      isMatched && 'border-emerald-500/40 bg-emerald-500/10'
                    )}
                  >
                    <div className='mb-1.5 flex flex-wrap items-center gap-1.5'>
                      {!usageSchema && (
                        <Badge
                          variant='secondary'
                          className='bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300'
                        >
                          {tier.label || t('Default')}
                        </Badge>
                      )}
                      {isMatched && (
                        <Badge
                          variant='secondary'
                          className='bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                        >
                          {t('Matched')}
                        </Badge>
                      )}
                    </div>
                    {condSummary && (
                      <div className='text-muted-foreground mb-1.5 text-xs'>
                        {condSummary}
                      </div>
                    )}
                    <div
                      className={cn(
                        'grid gap-x-3 gap-y-1.5',
                        visiblePriceFields.length > 1 && 'grid-cols-2'
                      )}
                    >
                      {visiblePriceFields.map((field) => {
                        const value = field.value(tier)
                        const displayValue = priceValue(field, tier)
                        return (
                          <div key={field.id} className='min-w-0'>
                            <div className='text-muted-foreground text-xs font-medium break-words whitespace-normal'>
                              {breakdownPriceFieldLabel(field, t)}
                            </div>
                            <div
                              className={cn(
                                'break-words font-mono',
                                compact ? 'text-xs' : 'text-sm font-semibold'
                              )}
                            >
                              {value > 0 ||
                              ((field.showZero ||
                                field.unit === 'request' ||
                                field.unit === 'image') &&
                                Number.isFinite(value))
                                ? formatBreakdownPrice(
                                    displayValue,
                                    field,
                                    symbol,
                                    rate,
                                    t,
                                    groupTaskPriceOptions,
                                    i18n.language
                                  )
                                : '-'}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          <StaticDataTable
            className={cn(
              useDetailTierTable
                ? 'rounded-none border-0'
                : 'hidden rounded-none border-0 sm:block'
            )}
            tableClassName={tierTableClassName}
            headerRowClassName={
              useDetailTierTable
                ? 'border-none bg-muted/20 text-xs hover:bg-muted/20'
                : 'hover:bg-transparent'
            }
            data={displayedTiers}
            getRowKey={(_tier, index) => `tier-${index}`}
            getRowClassName={(tier) => {
              const isMatched = isBreakdownTierMatched(
                tier,
                tiers,
                matchedTierLabel,
                usageFacts,
                matchedBillingUnit,
                matchedFixedPrice
              )
              if (useDetailTierTable) {
                return cn(
                  'border-border/30 hover:bg-muted/10',
                  isMatched &&
                    'bg-emerald-50/70 hover:bg-emerald-50/70 dark:bg-emerald-500/10 dark:hover:bg-emerald-500/10'
                )
              }
              return cn(
                isMatched &&
                  'bg-emerald-50/70 hover:bg-emerald-50/70 dark:bg-emerald-500/10 dark:hover:bg-emerald-500/10'
              )
            }}
            columns={[
              {
                id: 'tier',
                header: tierColumnHeader,
                className: useDetailTierTable
                  ? 'text-foreground h-auto! px-6 py-3 font-medium whitespace-nowrap'
                  : cn(
                      'text-muted-foreground py-2 font-medium',
                      compact && 'h-8'
                    ),
                cellClassName: useDetailTierTable
                  ? 'px-6 py-3 whitespace-nowrap'
                  : cn(
                      'align-top whitespace-normal break-words',
                      compact ? 'py-2' : 'py-2.5'
                    ),
                cell: (tier) => {
                  if (useDetailTierTable) {
                    return detailConditionByTier.get(tier) ?? ''
                  }
                  const condSummary = formatBreakdownConditionSummary(
                    tier,
                    t,
                    usageSchema,
                    i18n.language,
                    tiers.length
                  )
                  const isMatched = isBreakdownTierMatched(
                    tier,
                    tiers,
                    matchedTierLabel,
                    usageFacts,
                    matchedBillingUnit,
                    matchedFixedPrice
                  )
                  if (compact && !usageSchema) {
                    return (
                      <div className='text-muted-foreground text-xs'>
                        {condSummary || tier.label || t('Default')}
                      </div>
                    )
                  }
                  return (
                    <>
                      <div className='flex flex-wrap items-center gap-1.5'>
                        {!usageSchema && (
                          <Badge
                            variant='secondary'
                            className='bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300'
                          >
                            {tier.label || t('Default')}
                          </Badge>
                        )}
                        {isMatched && (
                          <Badge
                            variant='secondary'
                            className='bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                          >
                            {t('Matched')}
                          </Badge>
                        )}
                      </div>
                      {condSummary && (
                        <div className='text-muted-foreground mt-1 text-xs'>
                          {condSummary}
                        </div>
                      )}
                    </>
                  )
                },
              },
              ...visiblePriceFields.map((field) => ({
                id: field.id,
                header: breakdownPriceFieldLabel(field, t),
                className: useDetailTierTable
                  ? 'text-foreground h-auto! px-6 py-3 text-right font-medium whitespace-nowrap'
                  : cn(
                      'text-muted-foreground py-2 text-right font-medium',
                      compact && 'h-8'
                    ),
                cellClassName: useDetailTierTable
                  ? 'px-6 py-3 text-right font-mono whitespace-nowrap'
                  : cn(
                      'text-right align-top font-mono',
                      compact ? 'py-2' : 'py-2.5'
                    ),
                cell: (tier: BreakdownTier) => {
                  const value = field.value(tier)
                  return value > 0 ||
                    ((field.showZero ||
                      field.unit === 'request' ||
                      field.unit === 'image') &&
                      Number.isFinite(value)) ? (
                    <span className={cn(!compact && 'font-semibold')}>
                      {formatBreakdownPrice(
                        priceValue(field, tier),
                        field,
                        symbol,
                        rate,
                        t,
                        groupTaskPriceOptions,
                        i18n.language
                      )}
                      {(compact || useDetailTierTable) &&
                        field.unit === 'token' &&
                        field.labelKind === 'i18n' &&
                        '/M'}
                    </span>
                  ) : (
                    '-'
                  )
                },
              })),
            ]}
          />
        </div>
      )}

      {hasRules && (
        <div>
          <div
            className={
              compact
                ? 'text-muted-foreground mb-1.5 text-xs font-medium'
                : 'text-foreground mb-2 text-sm font-semibold'
            }
          >
            {t('Conditional multipliers')}
          </div>
          <ul className='space-y-1.5'>
            {ruleGroups.map((group) => {
              const isMatched = group.matched === true
              const rowKey = nextOccurrenceKey(
                `${group.conditionText || JSON.stringify(group.conditions)}:${group.multiplier}`,
                requestRuleKeyOccurrences
              )
              return (
                <li
                  key={`group-${rowKey}`}
                  className={cn(
                    'bg-muted/50 flex items-center justify-between gap-3 rounded-md border border-transparent px-3 py-2',
                    isMatched && 'border-emerald-500/40 bg-emerald-500/10'
                  )}
                >
                  <span
                    className={cn(
                      'text-foreground break-all',
                      compact ? 'text-xs' : 'text-sm'
                    )}
                  >
                    {describeGroup(group, t, i18n.language)}
                  </span>
                  <Badge
                    variant='secondary'
                    className={cn(
                      'shrink-0 bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300',
                      isMatched &&
                        'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                    )}
                  >
                    {group.multiplier}x{isMatched && ` · ${t('Matched')}`}
                  </Badge>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </section>
  )
}
