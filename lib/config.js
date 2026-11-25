/**
 * ov-taskflow — Config schema (shared definition, importable without activating the plugin).
 *
 * ## Why every field is `.volatile()`
 *
 * `settings.describe()` skips a row entirely when `volatileForm(schema)` returns `undefined`, and
 * `volatileForm` only keeps fields whose nearest ancestor is volatile. Volatility also lets a save
 * apply without remounting the plugin — and the Host half reads the CURRENT config at dispatch
 * time, so a saved change affects the next NEW dispatch while in-flight children keep snapshots.
 *
 * ## Reviewer roster and lead threshold
 *
 * `reviewers` is the dynamic review roster (stable unique lowercase ids, 1–8 enabled) and `lead`
 * carries the main-session compaction threshold. The lead threshold applies through a NEW preset
 * snapshot on the NEXT new main Session (BasicCompactionEngine freezes config; a live Session
 * cannot be re-thresholded through the public preset API). Per-role child thresholds live on each
 * route and are materialized as preset snapshots per role dispatch.
 */
import z from '@deepseek-ai/schemastery'

/** One role's model route. Empty strings mean "unset"; the Host half falls back. */
const roleRoute = () => z.object({
  provider: z.string().default('').description('LLM provider id, e.g. zai-coding-cn.'),
  model: z.string().default('').description('Model id within that provider, e.g. glm-5.3.'),
  reasoningEffort: z.string().default('').description('Reasoning effort id; empty lets the model use its own default.'),
  thresholdRatio: z.number().default(0.8).description('该角色自动压缩阈值，0.2–0.95；经 preset 快照在新派发生效。'),
})

/** One dynamic reviewer: stable id, display name, focus, enabled flag and its own route. */
const reviewerRoute = () => z.object({
  id: z.string().default('').description('稳定审核者 id：小写字母开头，1–32 位小写字母/数字/连字符。'),
  name: z.string().default('').description('显示名。'),
  focus: z.string().default('').description('审核侧重，写进该审核者的派发上下文。'),
  enabled: z.boolean().default(true).description('参与之后的审核轮；1–8 位启用。'),
  provider: z.string().default('').description('LLM provider id。'),
  model: z.string().default('').description('Model id。'),
  reasoningEffort: z.string().default('').description('Reasoning effort id；空为模型默认。'),
  thresholdRatio: z.number().default(0.8).description('该审核线路自动压缩阈值，0.2–0.95。'),
})

export const Config = z.object({
  design: roleRoute().volatile().description('Designer role route.'),
  implement: roleRoute().volatile().description('Implementer role route.'),
  reviewers: z.array(reviewerRoute()).volatile().description('动态审核名单；保存后对之后的新任务审核轮生效，进行中的审核轮保留快照。'),
  lead: z.object({
    thresholdRatio: z.number().default(0.6).description('主 Session 自动压缩阈值 0.2–0.95；仅对之后新建的主 Session 生效。'),
  }).volatile().description('主 Session 压缩设置。'),
})

export default Config
