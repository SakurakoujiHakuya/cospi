/**
 * 密钥不落盘(§49):配置里的引用串在加载时解析成实值——`"env:VAR"` / `"cospienv://VAR"`(同一变量面,
 * 后者=resolver 统一面的内置特例)解析为 `process.env[VAR]`;`"sha256:<64hex>"`/裸 40 位 hex 等**引用形态**
 * 不注入值(摘要不是密钥,但也不许当明文喂给上游)。
 * fail-closed:变量缺失或 provider 未登记=加载即拒(空密钥是静默故障,响亮失败才是对的;#148/#169 教训)。
 * 解析深度=全结构递归(对象/数组);其余字符串原样通过。
 */

import { defaultResolvers, isResolverRef, resolverRefPath, type ResolverRegistry } from "./resolver.ts";

const ENV_PREFIX = "env:";

/** 是否引用形态(要给 resolver 解析的串);普通文本/普通 URL 不算。 */
export function isSecretRef(value: string, registry: ResolverRegistry = defaultResolvers()): boolean {
  if (value.startsWith(ENV_PREFIX) || value.startsWith("cospienv://")) return true;
  return isResolverRef(value, registry);
}

/** 引用里的路径/键段(供比较与脱敏);非引用 = null。 */
export function resolverRefPathOf(value: string, registry: ResolverRegistry = defaultResolvers()): string | null {
  return resolverRefPath(value, registry);
}

export function resolveSecrets<T>(value: T, registry: ResolverRegistry = defaultResolvers()): T {
  if (typeof value === "string") {
    if (!isSecretRef(value, registry)) return value;
    const got = registry.resolve(value, { env: process.env });
    if (!got.ok) throw new Error(`配置引用解析失败 ⇒ 拒(fail-closed):${got.reason}`);
    if (got.spec.kind !== "secret") return value; // 摘要/传输引用:引用面认得,但不往配置里注值
    const name = got.spec.key;
    const raw = process.env[name];
    if (raw === undefined || raw === "") throw new Error(`环境变量未设置: ${name}(配置引用 ${value})`);
    return raw as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => resolveSecrets(v, registry)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = resolveSecrets(v, registry);
    return out as unknown as T;
  }
  return value;
}

/** 明文探测(doctor 用):配置文本里是否存在不走 env: 的疑似密钥字段。 */
export function hasInlineSecrets(cfg: unknown, fields = ["key", "token", "secret", "apiKey", "app_secret", "webhook_secret"]): boolean {
  const walk = (v: unknown): boolean => {
    if (typeof v === "string") return false;
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        // 引用形态(可换、不落盘)不算明文;认不出的 scheme 也不算 ⇒ 由 resolveSecrets 那一侧 fail-closed
        if (fields.includes(k) && typeof val === "string" && val.length > 0 && !isSecretRef(val) && val !== "any-string") return true;
        if (walk(val)) return true;
      }
    }
    return false;
  };
  return walk(cfg);
}

/** 模板类文件名:文件名本身放行(常态不含真凭据),但内容仍要过 findSecretText。 */
export const TEMPLATE_CONFIG_NAMES: readonly string[] = [".env.example", ".env.sample", ".env.template"];

/**
 * 敏感文件清单唯一真源(issue#42 判定面 / #242 提交面 / #243 清单一致性面共用这一份)。
 * 一条目一行、两列同源:`re` = 运行时判定;`globs` = 同一条目在 `.gitignore` 里的等价写法。
 *
 * 为什么要 `globs` 这一列:脚手架生成的 `.gitignore` 过去**手抄**这份清单,抄漏的 `principals.json` /
 * `oauth.json` / `credentials.json` 就是 #242 的现场(引导态与 CI 的提交面因此零防线)。加一条判定 = 加一行,
 * 忽略面自动跟上 ⇒ 「什么算密钥文件」与「`.gitignore` 忽略什么」从此读同一张表,不会再各漂一半。
 */
const SENSITIVE_PATTERNS: readonly { globs: readonly string[]; re: RegExp }[] = [
  { globs: [".env", ".env.*"], re: /^\.env(\..+)?$/ }, // .env / .env.local / .env.production…(模板三件按名放行,见 TEMPLATE_CONFIG_NAMES)
  { globs: [".npmrc"], re: /^\.npmrc$/ },
  { globs: [".netrc"], re: /^\.netrc$/ },
  { globs: [".pypirc"], re: /^\.pypirc$/ },
  { globs: ["*.secret"], re: /\.secret$/ }, // 含 daemon.secret
  { globs: ["principals.json"], re: /^principals\.json$/ },
  { globs: ["oauth.json"], re: /^oauth\.json$/ },
  { globs: ["credentials.json"], re: /^credentials\.json$/ },
  { globs: ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"], re: /^id_(rsa|dsa|ecdsa|ed25519)$/ },
  { globs: ["*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx"], re: /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/ },
  { globs: ["cospi.db", "cospi.db-*"], re: /^cospi\.db(\-.+)?$/ }, // 原始库文件与其 -wal/-shm/-journal 伴生件
];

/**
 * 清单本体(#243):`.gitignore` 派生与「清单一致性」探针都从这里取,不再各抄一份副本。
 * 与 `SENSITIVE_PATTERNS` 同源 ⇒ 文档/脚手架/探针要引用清单时引用这份,不重抄。
 */
export const SENSITIVE_GLOBS: readonly string[] = SENSITIVE_PATTERNS.flatMap((p) => [...p.globs]);

/** 运行期产物(#242):落实例根的日志与写锁,与「runtime 三区不进 git」同口径 ⇒ 一并进 `.gitignore`。 */
export const RUNTIME_ARTIFACT_GLOBS: readonly string[] = ["daemon.log", "daemon.pid", "write.lock"];

/** 文件名是否属运行期产物(不是凭据,但同样不许进 git;#242 的第二个漏面)。 */
export function isRuntimeArtifactName(name: string): boolean {
  return RUNTIME_ARTIFACT_GLOBS.includes(name.replace(/\\/g, "/").split("/").pop() ?? name);
}

/** 文件名是否属敏感面(模板类 .env 变体除外——它们按名放行,由内容扫描兜底)。 */
export function isSensitiveFileName(name: string): boolean {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  if (TEMPLATE_CONFIG_NAMES.includes(base)) return false;
  return SENSITIVE_PATTERNS.some((p) => p.re.test(base));
}

/** 逻辑/相对/绝对路径统一入口:取末段文件名判定,斜杠两种写法都吃。 */
export function isSensitivePath(rel: string): boolean {
  return isSensitiveFileName(rel.replace(/\\/g, "/").split("/").pop() ?? rel);
}

/** 模板类文件名(.env.example 等):文件名豁免,内容仍要过 findSecretText——豁免只到名字为止。 */
export function isTemplateConfigPath(rel: string): boolean {
  const base = rel.replace(/\\/g, "/").split("/").pop() ?? rel;
  return TEMPLATE_CONFIG_NAMES.includes(base);
}

/** 明文凭据特征(值形态):命中只回规则名,绝不回显原值。 */
const SECRET_TEXT_RES: { name: string; re: RegExp }[] = [
  { name: "api-key", re: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: "chat-bot-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/gi },
  { name: "quoted-secret", re: /[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*[:=][ \t]*["'][^"'\s]{6,}["']/g },
  // 带口令的连接串(postgres://user:pass@host、mysql://…):整串就是凭据,不要求口令本身像密钥。
  { name: "conn-string", re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql|sqlserver):\/\/[^\s/'"]*:[^\s/'"]+@[^\s"']+/gi },
  // 键名带凭据词 + 值带引号(≥8 位):"token: value" 与 password = computeHash(x) 这类散文/代码形状
  // 不算凭据——宁可少拦,也不要让文档和代码片段把审计与备份闸门永久弄红。
  { name: "secret-name", re: /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{8,}["']/g },
  // .env 形状(行首大写变量名 = 裸值):.env / .env.example / 配置样例里的真实赋值。
  { name: "env-assign", re: /^[ \t]*[A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*[ \t]*=[ \t]*\S/gm },
];

/** 文本里是否含明文凭据特征(提交审计/进化流/归档导出的内容闸门)。 */
export function findSecretText(text: string): string[] {
  const hits = new Set<string>();
  for (const p of SECRET_TEXT_RES) {
    if (new RegExp(p.re.source, p.re.flags.replace("g", "")).test(text)) hits.add(p.name);
  }
  return [...hits];
}

/**
 * 出口内容闸门的总判定(issue#46):特征规则 + 已知名单两层一起问,只回命中的类别名。
 * 给「宁可整段抑制」的调用方用——它们不要改写后的文本(改写在途 = 补丁对不上原文),
 * 只要一个诚实的「这段还能不能原样出去」。名单命中记作 known-value:类别名不是凭据,原值不回显。
 */
export function findSecretLeaks(text: string, vault?: SecretVault): string[] {
  const hits = new Set<string>(findSecretText(text));
  if (vault?.known(text)) hits.add("known-value");
  return [...hits];
}

/** 特征规则命中后的替换值:不含原值,也不含可猜长度(末四位/长度一律不给)。 */
const REDACTED = (rule: string): string => `[REDACTED:${rule}]`;

/** 凭据值的编码派生形式:原文 + JSON 转义 + URL 编码 + 标准/URL-safe base64。 */
function secretForms(value: string): string[] {
  const buf = Buffer.from(value, "utf8");
  const b64 = buf.toString("base64");
  const b64url = b64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const forms = new Set<string>([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]);
  if (value.length >= 8) {
    if (b64.length > 8) forms.add(b64);
    if (b64url.length > 8) forms.add(b64url);
  }
  return [...forms].filter((f) => f.length >= 6);
}

export interface RedactResult {
  text: string;
  /** 命中规则名 → 次数(审计只记规则与次数,不记原值)。 */
  hits: Record<string, number>;
}

/**
 * 出口脱敏唯一真源(§49 / issue#41):任何要离开可信内存的文本(上行请求体、工具回包、
 * 归档与备份内容)先过这里。两层:
 *  ① values 里的已知凭据值连同 URL 编码/JSON 转义/base64 派生形式一并替换——跨块与换编码都拦得住;
 *  ② SECRET_TEXT_RES 特征兜底,拦住清单外的新凭据。
 * 只替换不截断:改写不了的整段由调用方按 hits 自行决定抑制与否。绝不抛错,永不回显原值。
 */
export function redactSecrets(text: string, values?: Iterable<string>): RedactResult {
  const hits: Record<string, number> = {};
  let out = text;
  // 调用方可以直接给已编码好的片段(SecretVault 缓存过),也可以是原值——这里一律再展开一次,
  // 子串命中才能被连根拔掉。
  const known = new Set<string>();
  for (const v of values ?? []) {
    if (typeof v !== "string" || v.length < 6) continue;
    for (const f of secretForms(v)) known.add(f);
  }
  // 长的先替:短片段往往是长值的子串,后替会把残留拼回去。
  for (const form of [...known].sort((a, b) => b.length - a.length)) {
    if (!out.includes(form)) continue;
    const re = new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    const n = (out.match(re) ?? []).length;
    if (n > 0) hits["known-value"] = (hits["known-value"] ?? 0) + n;
    out = out.replace(re, REDACTED("known-value"));
  }
  for (const p of SECRET_TEXT_RES) {
    const re = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g");
    const n = (out.match(re) ?? []).length;
    if (n > 0) hits[p.name] = (hits[p.name] ?? 0) + n;
    out = out.replace(re, REDACTED(p.name));
  }
  return { text: out, hits };
}

/**
 * 已知凭据集合(issue#41):只驻留内存,不给任何出口读回原值。
 * 两个来源:① env_kv 键值(含轮换前的旧值——活跃会话窗口里它们仍然解得开);
 * ② 任务自己那份 .env/.env.*(纯文本解析,不执行 shell、不扫家目录)。
 * 名单只用于把 ② 这类低熵短口令从输出里拔掉:工具照常能读 .env(靠引用与白名单供给),
 * 回显与落盘面见不到明文。
 */
export class SecretVault {
  private readonly forms = new Set<string>();
  /** 形式 → 来源标识(键名/掩码,不含明文):只给取证口读,出口闸门据此点名「哪条被扫到」。 */
  private readonly origin = new Map<string, string>();

  /** 清空名单(重算用:轮换后旧值也要重新展开,免得漏掉新值)。 */
  clear(): void {
    this.forms.clear();
    this.origin.clear();
  }

  /**
   * 已知值的编码派生形式(私有名单,不给任何出口读回原值)。
   * 只用于「订阅/审计里把明文再扫一遍」这类只问有无的场合。
   */
  formsOf(value: string): string[] {
    return secretForms(value);
  }

  /** 名单规模上限:超过就不再收录(每多一个片段,出口脱敏就多扫一遍全文)。 */
  get full(): boolean {
    return this.forms.size >= 512;
  }

  /**
   * 登记一个已知凭据值(含其编码派生形式);短于 6 位不参与——必然误伤。
   * `name` 是来源标识(键名/文件路径),只用于取证口点名,永不进任何出口。
   */
  add(value: string | null | undefined, name = "known-value"): this {
    if (this.full) return this;
    if (typeof value === "string" && value.length >= 6) {
      for (const f of secretForms(value)) {
        this.forms.add(f);
        if (!this.origin.has(f)) this.origin.set(f, name);
      }
    }
    return this;
  }

  /** 从 .env 风格文本收键值(行级解析,不猜 shell 语法);键名一并入名单当来源标识。 */
  addEnvText(text: string, where = "env-text"): this {
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/);
      if (m) this.add(m[2]!.replace(/^["']|["']$/g, ""), `${where}:${m[1]}`);
    }
    return this;
  }

  /**
   * 这段值像不像凭据(路径/URL 一律不算)。
   * 名单是**子串**匹配的:把 `/Users/x/proj` 这类路径收进来,等于让每个「载荷里出现该路径」
   * 的请求都判成泄漏——worker 的请求体必然带自己的 session 目录,于是每条票必 400。
   */
  static isSecretLike(name: string, value: string): boolean {
    if (/_(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)$/i.test(name)) return true;
    if (value.startsWith("/") || value.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(value)) return false;
    return !value.includes("://");
  }

  /**
   * 取证口:这段载荷里命中了**哪些**已知凭据(只给来源标识,零明文)。
   * 判定仍走 `known`/`payloadLeaks`;这里只回答「是哪条」,供 400 文案与台账定位用。
   */
  hitNames(text: string): string[] {
    const hits = new Set<string>();
    for (const [form, name] of this.origin) if (text.includes(form)) hits.add(name);
    return [...hits];
  }

  get size(): number {
    return this.forms.size;
  }

  /** 出口脱敏:先拨已知值(含派生形式),再用特征规则兜底。 */
  redact(text: string): RedactResult {
    return redactSecrets(text, this.forms);
  }

  /** 只问「有没有命中」,不改写:给「宁可整段抑制」的调用方当开关用。 */
  leaks(text: string): boolean {
    const r = this.redact(text);
    return Object.keys(r.hits).length > 0;
  }

  /**
   * 只问「这段里有没有已知的真实凭据」(含其编码派生形式),不看形态猜测。
   * 硬拦口用这个:按形态拦会把「代码里引用了 token 字样」一并拒掉——那是把工具废掉,
   * 不是安全。已知值漏出去才是真泄漏。
   */
  known(text: string): boolean {
    if (this.forms.size === 0) return false;
    for (const f of this.forms) if (text.includes(f)) return true;
    return false;
  }
}

/**
 * 递归扫一段结构化载荷(数组/对象/嵌套字符串),问「有没有夹带凭据」。
 * 上行请求体走这里:结构里的密钥和散在文本里的密钥一样要拦。
 */
export function payloadLeaks(vault: SecretVault, value: unknown): boolean {
  if (typeof value === "string") return vault.known(value);
  if (Array.isArray(value)) return value.some((v) => payloadLeaks(vault, v));
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some((v) => payloadLeaks(vault, v));
  return false;
}

/** 与 `payloadLeaks` 同遍历形状,但返回命中的来源标识(空数组=没命中);只给取证口用。 */
export function payloadLeakNames(vault: SecretVault, value: unknown): string[] {
  if (typeof value === "string") return vault.hitNames(value);
  if (Array.isArray(value)) return [...new Set(value.flatMap((v) => payloadLeakNames(vault, v)))];
  if (value && typeof value === "object") return [...new Set(Object.values(value as Record<string, unknown>).flatMap((v) => payloadLeakNames(vault, v)))];
  return [];
}
