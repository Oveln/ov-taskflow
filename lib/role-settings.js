export const DEFAULT_ROUTES = {
  design: { provider: 'zai-coding-cn', model: 'glm-5.3', reasoningEffort: 'high', thresholdRatio: 0.8 },
  implement: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max', thresholdRatio: 0.8 },
  'review-a': { id: 'a', name: '审核 A', provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: '', thresholdRatio: 0.8, focus: '需求、行为和边界', enabled: true },
  'review-b': { id: 'b', name: '审核 B', provider: 'xc', model: 'gpt-6.1-sol', reasoningEffort: '', thresholdRatio: 0.8, focus: '代码、测试和回归', enabled: true },
}
export function cfgValue(config, key) { const value = config?.[key]; return typeof value?.get === 'function' ? value.get() : value }
function ratio(value, fallback) { const number = value ?? fallback; if (typeof number !== 'number' || !Number.isFinite(number) || number < 0.2 || number > 0.95) throw new Error('自动压缩 thresholdRatio 必须介于 0.2 和 0.95'); return number }
function route(raw, fallback) {
  return { provider: raw?.provider?.trim() || fallback.provider, model: raw?.model?.trim() || fallback.model, reasoningEffort: typeof raw?.reasoningEffort === 'string' ? raw.reasoningEffort : fallback.reasoningEffort || '', thresholdRatio: ratio(raw?.thresholdRatio, fallback.thresholdRatio) }
}
export function normalizeSettings(config = {}) {
  const raw = cfgValue(config, 'reviewers')
  const reviewers = (raw?.length ? raw : [ { ...DEFAULT_ROUTES['review-a'], ...cfgValue(config, 'review-a') }, { ...DEFAULT_ROUTES['review-b'], ...cfgValue(config, 'review-b') } ]).map(r => ({
    ...route(r, DEFAULT_ROUTES['review-a']),
    id: r.id,
    name: r.name || r.id,
    focus: typeof r.focus === 'string' ? r.focus.slice(0, 200) : '',
    enabled: r.enabled !== false,
  }))
  if (reviewers.length > 8 || reviewers.some(r => !/^[a-z][a-z0-9-]{0,31}$/.test(r.id)) || new Set(reviewers.map(r => r.id)).size !== reviewers.length) throw new Error('审核者 id 无效或重复 duplicate；最多 8 人')
  const enabled = reviewers.filter(r => r.enabled)
  if (enabled.length < 1 || enabled.length > 8) throw new Error('启用的审核者必须为 1–8 位')
  return { design: route(cfgValue(config, 'design'), DEFAULT_ROUTES.design), implement: route(cfgValue(config, 'implement'), DEFAULT_ROUTES.implement), reviewers, lead: { thresholdRatio: ratio(cfgValue(config, 'lead')?.thresholdRatio, 0.6) } }
}
/** Plan interface name — resolveRoleSettings(config) returns routes, lead threshold and reviewer roster. */
export const resolveRoleSettings = normalizeSettings
export function routeFor(settings, role) {
  const value = role.startsWith('review-') ? settings.reviewers.find(r => `review-${r.id}` === role && r.enabled) : settings[role]
  if (!value) throw new Error(`角色未配置或未启用: ${role}`)
  return value
}
