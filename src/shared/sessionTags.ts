/**
 * Curated session tag presets and zero-cost local prompt-based auto-tagging.
 *
 * Keeps the tag vocabulary compact and consistent across Desktop, Mobile PWA,
 * and Core while allowing custom user tags at any time.
 */

export const SIDE_CHAT_INTERNAL_TAG = '__patchbay_side_chat__'

export type RecommendedSessionTagId = 'feat' | 'bug' | 'refactor' | 'review' | 'docs' | 'ops'

export interface RecommendedSessionTag {
  id: RecommendedSessionTagId
  label: string
  description: string
}

export const RECOMMENDED_SESSION_TAGS: ReadonlyArray<RecommendedSessionTag> = [
  { id: 'feat', label: '功能开发', description: '新增功能、特性实现或需求开发' },
  { id: 'bug', label: '缺陷修复', description: '报错排查、缺陷修复与异常处理' },
  { id: 'refactor', label: '重构优化', description: '代码重构、结构整理与冗余清理' },
  { id: 'review', label: '审查调研', description: '代码审查、方案评估与原理排查' },
  { id: 'docs', label: '文档规范', description: '文档编写、注释、README 与规范更新' },
  { id: 'ops', label: '构建配置', description: '构建脚本、依赖升级、环境与发布配置' }
]

const RECOMMENDED_TAG_MAP = new Map<string, RecommendedSessionTag>(
  RECOMMENDED_SESSION_TAGS.map((item) => [item.id, item])
)

export function getRecommendedSessionTag(tag: string): RecommendedSessionTag | undefined {
  return RECOMMENDED_TAG_MAP.get(tag)
}

export function formatSessionTagTooltip(tag: string): string {
  const preset = RECOMMENDED_TAG_MAP.get(tag)
  return preset ? `#${tag} · ${preset.label}（${preset.description}）` : `#${tag}`
}

export interface MergedSessionTagSuggestion {
  tag: string
  preset?: RecommendedSessionTag
}

/**
 * Returns curated presets first, followed by up to `maxCustom` existing custom tags
 * (deduplicated and stripped of internal system markers).
 */
export function mergeSessionTagSuggestions(
  existingTags: ReadonlyArray<string>,
  maxCustom: number = 8
): MergedSessionTagSuggestion[] {
  const result: MergedSessionTagSuggestion[] = RECOMMENDED_SESSION_TAGS.map((preset) => ({
    tag: preset.id,
    preset
  }))
  const seen = new Set<string>(RECOMMENDED_SESSION_TAGS.map((p) => p.id))
  let customCount = 0
  for (const raw of existingTags) {
    const tag = raw.trim()
    if (!tag || tag === SIDE_CHAT_INTERNAL_TAG || seen.has(tag)) continue
    seen.add(tag)
    result.push({ tag })
    customCount += 1
    if (customCount >= maxCustom) break
  }
  return result
}

const FENCED_CODE_BLOCK_RE = /(?:```[\s\S]*?```|~~~[\s\S]*?~~~)/g
const UNCLOSED_FENCE_RE = /(?:```|~~~)[\s\S]*$/g
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\([^)]+\)/g
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g
const INLINE_CODE_RE = /`([^`\r\n]+)`/g
const AT_FILE_MENTION_RE =
  /(^|\s)@(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s@]*[\\/][^\s@]*|[^\s@]+\.[A-Za-z0-9]{1,10})(?=\s|$|[，。！？、,;；:：)])/g
const BARE_URL_RE = /https?:\/\/\S+/gi
const MEANINGFUL_CHAR_RE = /[\p{Script=Han}\p{Letter}\p{Number}]/gu

interface TagRule {
  id: RecommendedSessionTagId
  strong: RegExp[]
  weak: RegExp[]
}

const TAG_RULES: ReadonlyArray<TagRule> = [
  {
    id: 'bug',
    strong: [
      /\b(?:bug|bugs|bugfix|hotfix|fix(?:ed|ing)?|crash(?:ed|ing)?|traceback|stack\s*trace|uncaught|unhandled|regression|deadlock|segfault)\b/i,
      /\b(?:typeerror|referenceerror|syntaxerror|rangeerror|enoent|econnrefused|err_[a-z0-9_]+)\b/i,
      /(?:修复|修一下|修个|解决(?:一下)?(?:这个)?(?:报错|错误|问题|异常|故障)|报错|崩溃|闪退|白屏|黑屏|卡死|死循环|乱码|错位|不生效|没生效|无效|失效|打不开|连不上|崩了|挂了|踩坑|排查.*(?:报错|失败|异常|崩溃)|(?:构建|编译|启动|运行|打包|测试|保存|加载)失败)/
    ],
    weak: [
      /\b(?:error|exception|failed|failing|broken|stuck|freeze|frozen|issue)\b/i,
      /(?:不对|不正确|异常|故障|奇怪|为什么.*(?:没有|不能|不行|报错|失败))/
    ]
  },
  {
    id: 'review',
    strong: [
      /\b(?:code\s*review|pr\s*review|review|audit|inspect|investigate)\b/i,
      /(?:代码审查|代码评审|代码复核|复核(?:一下)?|评审(?:一下)?|审阅(?:一下)?|审查(?:一下)?|只读(?:分析|评估|排查)|评估(?:一下)?(?:方案|架构|设计|风险)|分析(?:一下)?(?:原因|原理|源码|架构|实现)|帮我看(?:一下|看).*(?:原因|原理|逻辑|现状|合不合理))/
    ],
    weak: [
      /\b(?:explain|why|how\s+does|compare|pros\s+and\s+cons)\b/i,
      /(?:为什么|怎么实现的|原理是什么|有没有必要|值不值得|是否需要|对比一下|区别是什么)/
    ]
  },
  {
    id: 'refactor',
    strong: [
      /\b(?:refactor(?:ing)?|restructure|decouple|dedupe|deduplicate|cleanup|clean\s+up|simplify)\b/i,
      /(?:重构|拆解|拆分(?:模块|组件|文件|函数)|解耦|抽离|抽象(?:一下|成)|整理(?:一下)?(?:代码|结构|目录)|清理(?:冗余|死代码|无用)|做减法|精简(?:一下)?(?:结构|代码|界面|顶栏))/
    ],
    weak: [
      /\b(?:rename|reorganize|migrate|rewrite|polish)\b/i,
      /(?:优化(?:一下)?(?:结构|代码|架构)|合并(?:一下)?(?:重复|逻辑)|统一(?:一下)?(?:写法|风格))/
    ]
  },
  {
    id: 'docs',
    strong: [
      /\b(?:readme|changelog|roadmap|jsdoc|typedoc|docs?|documentation|spec|handoff|markdown)\b/i,
      /(?:写(?:一篇|一份)?文档|更新(?:一下)?文档|补充(?:文档|注释|说明)|整理(?:笔记|文档|规范)|编写(?:规范|指南|手册|说明|施工图|设计文档)|同步文档)/
    ],
    weak: [/(?:文档|注释|说明文档|笔记|归档|总结文档)/]
  },
  {
    id: 'ops',
    strong: [
      /\b(?:ci\/cd|github\s+actions|workflow|dockerfile|docker|nginx|webpack|vite\.config|tsconfig|eslint|prettier|package\.json|pnpm|npm|yarn|electron-builder|nsis|installer|release|publish|deploy(?:ment)?)\b/i,
      /(?:配置(?:一下)?(?:构建|打包|环境|代理|端口|脚本|网关|ci|cd)|升级依赖|安装依赖|发包|发布版本|打\s*tag|构建脚本|打包脚本|环境变量|权限配置)/
    ],
    weak: [
      /\b(?:build\s+config|pipeline|script|env|deps|dependency|dependencies|toolchain)\b/i,
      /(?:打包|构建|发布|部署|依赖|脚本|环境配置)/
    ]
  },
  {
    id: 'feat',
    strong: [
      /\b(?:feat(?:ure)?|implement(?:ation)?|add\s+support|support\s+for|build\s+a|create\s+a)\b/i,
      /(?:新增|实现(?:一下|一个)?|开发(?:一下|一个)?|支持(?:一下)?|加一个|添加一个|增加(?:一个|支持)?|做(?:一个|成)|引入(?:一个)?|接入(?:一下)?|设计并实现|补上(?:一个)?(?:功能|入口|开关|按钮|能力))/
    ],
    weak: [
      /\b(?:add|create|introduce|enable|new)\b/i,
      /(?:能不能加|想要(?:一个)?|希望(?:支持|增加|加上)|做成)/
    ]
  }
]

// Explicit tie-break preference when two intents score identically above threshold
const TIE_BREAK_PRIORITY: ReadonlyArray<RecommendedSessionTagId> = [
  'bug',
  'review',
  'refactor',
  'docs',
  'ops',
  'feat'
]

function sanitizePromptForTagging(prompt: string): string {
  const withoutCode = prompt
    .replace(FENCED_CODE_BLOCK_RE, ' ')
    .replace(UNCLOSED_FENCE_RE, ' ')
    .replace(MARKDOWN_IMAGE_RE, '$1')
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(INLINE_CODE_RE, ' $1 ')
    .replace(AT_FILE_MENTION_RE, '$1 ')
    .replace(BARE_URL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  // Focus on the opening intent so long pasted logs or context tails don't skew classification
  return withoutCode.slice(0, 420)
}

/**
 * Conservatively derives a single curated tag (`feat` | `bug` | `refactor` |
 * `review` | `docs` | `ops`) from the session's first user prompt.
 *
 * Returns `null` when intent is ambiguous, purely conversational, or empty.
 */
export function deriveSessionTagFromPrompt(prompt: string): RecommendedSessionTagId | null {
  if (typeof prompt !== 'string' || !prompt.trim()) return null

  const cleaned = sanitizePromptForTagging(prompt)
  if (!cleaned) return null

  const meaningful = cleaned.match(MEANINGFUL_CHAR_RE)
  if (!meaningful || meaningful.length < 3) return null

  const scores = new Map<RecommendedSessionTagId, { score: number; strongHits: number }>()
  for (const rule of TAG_RULES) {
    let strongHits = 0
    let weakHits = 0
    for (const re of rule.strong) {
      if (re.test(cleaned)) strongHits += 1
    }
    for (const re of rule.weak) {
      if (re.test(cleaned)) weakHits += 1
    }
    const score = strongHits * 3 + Math.min(weakHits, 2)
    if (score > 0) {
      scores.set(rule.id, { score, strongHits })
    }
  }

  if (scores.size === 0) return null

  // Require at least one strong intent signal (score >= 3) to avoid noisy guesswork
  const candidates = [...scores.entries()]
    .filter(([, meta]) => meta.strongHits >= 1 && meta.score >= 3)
    .sort((a, b) => {
      if (b[1].score !== a[1].score) return b[1].score - a[1].score
      if (b[1].strongHits !== a[1].strongHits) return b[1].strongHits - a[1].strongHits
      return TIE_BREAK_PRIORITY.indexOf(a[0]) - TIE_BREAK_PRIORITY.indexOf(b[0])
    })

  if (candidates.length === 0) return null

  const [bestId, bestMeta] = candidates[0]!
  // Guard against read-only review prompts that also mention "bug" or "refactor"
  if (bestId !== 'review') {
    const reviewMeta = scores.get('review')
    if (
      reviewMeta &&
      reviewMeta.strongHits >= 1 &&
      /(?:只读|不要改代码|先别改|只看|仅评审|仅复核|code\s*review|pr\s*review)/i.test(cleaned)
    ) {
      return 'review'
    }
  }

  // If best score is strong enough, return it
  return bestMeta.score >= 3 ? bestId : null
}
