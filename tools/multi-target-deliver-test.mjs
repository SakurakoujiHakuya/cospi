// issue#289 多目标交付验收台架(自含、确定性、ok() 计分):
//   ① N 目标 → N 行(IM + 邮件 + Webhook):im_notify 行数与目标数一致、once_key 统一为 deliver:<ticket>:<asg>:<target>、
//      群隔离(§33.5)在多目标中逐目标执法(非 public 群只收摘要且不落 artifact 交付记录);
//   ② 重放不重复:effects 崩溃重放 / finishAssignment 重复回写 / notify 重调均 0 重复投递,im_notify 确认时刻不变;
//   ③ 部分目标失败不回滚其他目标:目标 2 失败时目标 1/3 保持已确认,仅目标 2 释放占位并退避重试;恢复后只补投目标 2;
//      同时覆盖 direct channels.notify 与 channels.deliverMulti(OutputDoc.refs) 两条入口;
//   ④ report_artifact.target 与投递目标一一对应:targetsForArtifact 精确反查「这个产物投给了谁」(失败目标不混入,补投后齐备);
//   ⑤ 老库 im_notify 加法迁移:无 target 列老表安全重建为复合主键 (ticket_id, assignment_id, target) 且保留旧行回填 target;
//   ⑥ 403/404 同形面 + 面板投递账(buildDeliverRows)逐目标状态对齐 + trace 节点带 target。
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Engine,
  LocalAssetStore,
  openDb,
  ensureImNotifyTable,
  deliverOnceKey,
  resolveDeliverTargets,
  targetsForArtifact,
  listArtifactLinks,
  setPrincipal,
} from "../packages/core/src/index.ts";
import { ChannelManager } from "../packages/channel/src/index.ts";
import { mountPanel } from "../packages/webview/src/index.ts";
import { buildDeliverRows } from "../packages/webview/ui/src/api.ts";

let passed = 0;
let failed = 0;
const ok = (cond, msg) => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.error(`  ✗ ${msg}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = async (pred, ms = 3000) => {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await sleep(20);
  return pred();
};
const sha = (s) => createHash("sha256").update(s).digest("hex");

const box = mkdtempSync(join(tmpdir(), "cospi-multi-deliver-"));
const assets = new LocalAssetStore(join(box, "assets"));
const engine = new Engine(join(box, "state"), { assets });
const channels = new ChannelManager({ baseUrl: "http://127.0.0.1:1/v1", db: engine.db, effects: engine });

// 三类投递适配器:IM + 邮件 + Webhook(可按目标注入故障)
const sent = [];
const failTargets = new Set();
const mkAdapter = (name, resolveTarget) => ({
  name,
  ...(resolveTarget ? { resolveTarget } : {}),
  send: async (target, output, opts) => {
    const full = `${name}:${target}`;
    if (failTargets.has(full)) throw new Error(`${name} transport 503 (${target})`);
    sent.push({ adapter: name, target, full, output, sessionKey: opts?.sessionKey });
  },
});
channels.register(mkAdapter("im", (t) => ({ kind: t.startsWith("grp-") ? "group" : "dm", id: t })));
channels.register(mkAdapter("email"));
channels.register(mkAdapter("webhook"));

// 生产同款 3 参接线:Engine 每目标独立 deliver_report → channels.notify(t, asg, target)
engine.onReport = async (t, asg, target) => {
  await channels.notify(t, asg ?? undefined, target ?? undefined);
};

const imRows = (ticketId) =>
  engine.db.$client.prepare("SELECT * FROM im_notify WHERE ticket_id = ? ORDER BY target").all(ticketId);
const effRows = (ticketId) =>
  engine.db.$client
    .prepare("SELECT * FROM effects WHERE kind = 'deliver_report' AND json_extract(payload,'$.ticketId') = ? ORDER BY once_key")
    .all(ticketId);

// ================= ① N 目标 → N 行 + once_key 统一 + report_artifact 1:1 反查 + 群隔离 =================
console.log("① N 目标 → N 行(IM + 邮件 + Webhook) + report_artifact 反查 + 群隔离");
{
  const targets = ["im:u1", "email:cto@example.com", "webhook:ops"];
  const sub = engine.submit({ text: "季度审计汇总", user: "alice", channel: "im:u1", deliverTargets: targets });
  const wd = join(box, "wd-1");
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, "audit.md"), "# 审计结论\n全部通过\n");
  const cap = engine.collectWorkProducts(sub.assignmentId, { cwd: wd, prefix: `workers/${sub.ticketId}/session/${sub.assignmentId}` });
  const ref = cap.taken.find((p) => !p.skipped).ref;

  engine.finishAssignment(sub.assignmentId, true, { result: "审计汇总完成: 3 项指标全绿" });
  const effs = effRows(sub.ticketId);
  ok(effs.length === 3, `①3 目标 → 3 条 deliver_report effects 行(got ${effs.length})`);
  const expectedKeys = targets.map((t) => deliverOnceKey(sub.ticketId, sub.assignmentId, t)).sort();
  ok(
    JSON.stringify(effs.map((e) => e.once_key).sort()) === JSON.stringify(expectedKeys),
    `①once_key 统一为 deliver:<ticket>:<asg>:<target>(got ${effs.map((e) => e.once_key).join(", ")})`,
  );

  engine.tick();
  ok(await settle(() => effRows(sub.ticketId).every((e) => e.status === "done")), "①3 条 deliver_report 全部收口 done");
  const rows = imRows(sub.ticketId);
  ok(rows.length === 3 && rows.every((r) => r.sent_ts !== null), `①im_notify 恰 3 行且全部确认(${rows.length})`);
  ok(
    JSON.stringify(rows.map((r) => r.target).sort()) === JSON.stringify([...targets].sort()),
    `①im_notify.target 与目标清单一一对应(${rows.map((r) => r.target).join(", ")})`,
  );
  const msg1 = sent.filter((s) => targets.includes(s.full));
  ok(msg1.length === 3 && msg1.every((m) => m.sessionKey === m.full), "①三类渠道各投 1 条且 sessionKey 对齐各自目标");
  const who = targetsForArtifact(engine.db, ref);
  ok(
    JSON.stringify([...who].sort()) === JSON.stringify([...targets].sort()),
    `①targetsForArtifact 精确反查「这个产物投给了谁」(${who.join(", ")})`,
  );

  // ================= ② 重放不重复 =================
  console.log("② 重放不重复(崩溃重放 / finishAssignment 二次回写 / notify 重调)");
  const beforeSentTs = rows.map((r) => `${r.target}=${r.sent_ts}`).join("|");
  engine.db.$client
    .prepare("UPDATE effects SET status = 'pending', next_ts = ?, last_error = NULL WHERE kind = 'deliver_report' AND json_extract(payload,'$.ticketId') = ?")
    .run(new Date().toISOString(), sub.ticketId);
  engine.tick();
  ok(await settle(() => effRows(sub.ticketId).every((e) => e.status === "done")), "②崩溃重放 effects 全部收口");
  await sleep(50);
  ok(sent.filter((s) => targets.includes(s.full)).length === 3, "②崩溃重放零重复投递(仍 3 条)");
  ok(imRows(sub.ticketId).map((r) => `${r.target}=${r.sent_ts}`).join("|") === beforeSentTs, "②重放不改写 im_notify 确认时刻");

  // finishAssignment 重复回写:once_key 唯一索引去重,仍 3 行
  engine.finishAssignment(sub.assignmentId, true, { result: "审计汇总完成: 3 项指标全绿" });
  ok(effRows(sub.ticketId).length === 3, "②同派遣二次回写不增行(每目标 ≤ 1 行)");

  // 直接重调 channels.notify:每目标独立幂等跳过
  await channels.notify(engine.getTicket(sub.ticketId), sub.assignmentId);
  ok(sent.filter((s) => targets.includes(s.full)).length === 3, "②直调 notify 重放零重复投递");

  // 群隔离(§33.5):混合 DM + 非 public 群目标
  const mixTargets = ["im:u-dm", "im:grp-private"];
  const subMix = engine.submit({ text: "机密结论", user: "alice", channel: "im:u-dm", deliverTargets: mixTargets });
  const wdMix = join(box, "wd-mix");
  mkdirSync(wdMix, { recursive: true });
  writeFileSync(join(wdMix, "secret.md"), "SECRET-REPORT-BODY");
  const capMix = engine.collectWorkProducts(subMix.assignmentId, { cwd: wdMix, prefix: `workers/${subMix.ticketId}/session/${subMix.assignmentId}` });
  const mixRef = capMix.taken[0].ref;
  engine.finishAssignment(subMix.assignmentId, true, { result: "机密正文-CANARY-999" });
  engine.tick();
  ok(await settle(() => effRows(subMix.ticketId).every((e) => e.status === "done")), "①b 混合 DM+群目标收口");
  const dmMsg = sent.find((s) => s.full === "im:u-dm");
  const grpMsg = sent.find((s) => s.full === "im:grp-private");
  ok(String(dmMsg?.output).includes("机密正文-CANARY-999"), "①b 私聊目标收全文");
  ok(!String(grpMsg?.output).includes("机密正文-CANARY-999") && !String(grpMsg?.output).includes("secret.md"), "①b 非 public 群目标仅收摘要(正文与产物零泄漏)");
  ok(JSON.stringify(targetsForArtifact(engine.db, mixRef)) === JSON.stringify(["im:u-dm"]), "①b 非 public 群脱敏不记作产物已投达该群");
}

// ================= ③ 部分目标失败不回滚其他目标(Engine 队列 + 直调 notify 双验证) =================
console.log("③ 部分目标失败不回滚其他目标 + 恢复后只补投失败目标");
let partialTicketId = "";
let partialAsgId = "";
let partialRef = "";
{
  const targets = ["im:u2", "email:flaky@example.com", "webhook:ops2"];
  failTargets.add("email:flaky@example.com");
  const sub = engine.submit({ text: "部分失败探针", user: "alice", channel: "im:u2", deliverTargets: targets });
  partialTicketId = sub.ticketId;
  partialAsgId = sub.assignmentId;
  const wd = join(box, "wd-partial");
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, "diff.patch"), "+fixed bug\n");
  const cap = engine.collectWorkProducts(sub.assignmentId, { cwd: wd, prefix: `workers/${sub.ticketId}/session/${sub.assignmentId}` });
  partialRef = cap.taken[0].ref;

  engine.finishAssignment(sub.assignmentId, true, { result: "部分失败测试正文" });
  engine.tick();
  ok(
    await settle(() => {
      const es = effRows(sub.ticketId);
      const done = es.filter((e) => e.status === "done");
      const retry = es.filter((e) => e.status === "pending" && e.attempts >= 1 && !!e.last_error);
      return done.length === 2 && retry.length === 1;
    }),
    "③2 目标 done + 1 失败目标退避重试(部分失败不阻断其他目标)",
  );

  const midIm = imRows(sub.ticketId);
  ok(midIm.length === 2 && midIm.every((r) => r.sent_ts !== null), `③成功 2 目标 im_notify 不回滚,失败目标占位已释放(rows=${midIm.length})`);
  ok(!midIm.some((r) => r.target === "email:flaky@example.com"), "③失败目标不留死锁占位");
  const midWho = targetsForArtifact(engine.db, partialRef);
  ok(
    JSON.stringify([...midWho].sort()) === JSON.stringify(["im:u2", "webhook:ops2"]),
    `③失败期 report_artifact 只含实际送达的 2 目标(${midWho.join(", ")})`,
  );

  // ================= ⑥ 在部分失败态顺手验 403/404 同形面 + buildDeliverRows 逐目标状态 =================
  console.log("⑥ 403/404 同形面 + 面板投递账逐目标状态 + trace 节点带 target");
  const panel = mountPanel(engine);
  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const tp = req.headers["x-test-principal"];
    if (typeof tp === "string" && tp.includes(":")) {
      const [user, scope] = tp.split(":");
      setPrincipal(req, { user, scope });
    }
    if (!panel(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const rOwn = await fetch(`${base}/panel/audit?ticket=${sub.ticketId}`, { headers: { "x-test-principal": "alice:chat" } });
  const jOwn = await rOwn.json();
  ok(rOwn.status === 200 && jOwn.im_notify.length === 2 && jOwn.im_notify.every((n) => typeof n.target === "string" && n.target.length > 0), "⑥/panel/audit 200 且 im_notify 带 target");
  const dRows = buildDeliverRows(jOwn).filter((r) => r.target !== "");
  ok(dRows.length === 2 && dRows.every((r) => r.state === "delivered" && r.notify === "sent"), "⑥buildDeliverRows 逐目标对齐已投目标");
  // 若把未投达的 email 目标作为预登记关联行放进视图,buildDeliverRows 必须辨出它在途(inflight)而不是误判 delivered
  const probeView = {
    ...jOwn,
    artifact_links: [...jOwn.artifact_links, { assignment_id: sub.assignmentId, artifact_ref: partialRef, target: "email:flaky@example.com", ticket_id: sub.ticketId }],
  };
  const emailRow = buildDeliverRows(probeView).find((r) => r.target === "email:flaky@example.com");
  ok(emailRow?.state === "inflight" && emailRow?.notify === "none" && emailRow?.attempts === 1, `⑥buildDeliverRows 区分失败目标状态(got ${JSON.stringify(emailRow)})`);

  const rTrace = await fetch(`${base}/panel/trace?ticket=${sub.ticketId}`, { headers: { "x-test-principal": "alice:chat" } });
  const jTrace = await rTrace.json();
  const traceIm = (jTrace.chain ?? []).filter((n) => n.kind === "im_notify");
  ok(
    traceIm.length === 2 && traceIm.some((n) => n.id === `${sub.ticketId}:${sub.assignmentId}:im:u2`) && traceIm.some((n) => n.id === `${sub.ticketId}:${sub.assignmentId}:webhook:ops2`),
    "⑥/panel/trace 出站 im_notify 节点按目标分列 id",
  );

  // 跨人 403 / 查无 404 同形面(零目标名与产物名泄漏)
  const f403 = await fetch(`${base}/panel/audit?ticket=${sub.ticketId}`, { headers: { "x-test-principal": "mallory:chat" } });
  const f403Body = await f403.text();
  ok(f403.status === 403 && !f403Body.includes("flaky@example.com") && !f403Body.includes("diff.patch"), "⑥跨 user 读多目标票 /panel/audit = 403 零泄漏");
  const t403 = await fetch(`${base}/panel/trace?ticket=${sub.ticketId}`, { headers: { "x-test-principal": "mallory:chat" } });
  const t403Body = await t403.text();
  ok(t403.status === 403 && !t403Body.includes("flaky@example.com"), "⑥跨 user 读多目标票 /panel/trace = 403 零泄漏");
  const f404 = await fetch(`${base}/panel/audit?ticket=tkt-missing`, { headers: { "x-test-principal": "mallory:chat" } });
  const t404 = await fetch(`${base}/panel/trace?ticket=tkt-missing`, { headers: { "x-test-principal": "mallory:chat" } });
  ok(f404.status === 404 && t404.status === 404, "⑥查无此票 /panel/audit 与 /panel/trace 均 404");
  srv.close();

  // 恢复 email 目标并重试:只补投 email,im 与 webhook 零重复!
  failTargets.delete("email:flaky@example.com");
  const beforeImCount = sent.filter((s) => s.full === "im:u2").length;
  const beforeWhCount = sent.filter((s) => s.full === "webhook:ops2").length;
  engine.db.$client
    .prepare("UPDATE effects SET next_ts = ? WHERE once_key = ?")
    .run(new Date(Date.now() - 1000).toISOString(), deliverOnceKey(sub.ticketId, sub.assignmentId, "email:flaky@example.com"));
  engine.tick();
  ok(await settle(() => effRows(sub.ticketId).every((e) => e.status === "done")), "③故障恢复后失败目标重试收口");
  ok(
    sent.filter((s) => s.full === "im:u2").length === beforeImCount &&
      sent.filter((s) => s.full === "webhook:ops2").length === beforeWhCount &&
      sent.filter((s) => s.full === "email:flaky@example.com").length === 1,
    "③恢复后仅补投失败目标(已成功 2 目标零重复)",
  );
  ok(imRows(sub.ticketId).length === 3 && imRows(sub.ticketId).every((r) => r.sent_ts !== null), "③补投后 im_notify 齐 3 行");
  ok(
    JSON.stringify([...targetsForArtifact(engine.db, partialRef)].sort()) === JSON.stringify([...targets].sort()),
    "③补投后 report_artifact.target 与 3 目标完全对齐",
  );
}

// ================= ④ 直调 notify 与 deliverMulti(OutputDoc.refs) 部分失败 + 幂等 =================
console.log("④ 直调 notify & deliverMulti(OutputDoc.refs) 多目标扇出 + 部分失败 + 重放");
{
  // 4a: 直调 channels.notify(不传 target) 遇部分失败不回滚已成功目标,重调只补失败目标
  const dTargets = ["im:u-direct", "email:d-fail@example.com", "webhook:d-ops"];
  failTargets.add("email:d-fail@example.com");
  const subD = engine.submit({ text: "直调多目标", user: "alice", channel: "im:u-direct", deliverTargets: dTargets });
  let threw = false;
  try {
    await channels.notify(engine.getTicket(subD.ticketId), subD.assignmentId);
  } catch (e) {
    threw = String(e?.message ?? e).includes("email transport 503");
  }
  ok(threw, "④a 直调 notify 部分失败抛错告知调用方");
  ok(imRows(subD.ticketId).length === 2, "④a 直调部分失败不回滚其他 2 目标");
  failTargets.delete("email:d-fail@example.com");
  await channels.notify(engine.getTicket(subD.ticketId), subD.assignmentId);
  ok(imRows(subD.ticketId).length === 3 && sent.filter((s) => s.full === "im:u-direct").length === 1 && sent.filter((s) => s.full === "webhook:d-ops").length === 1 && sent.filter((s) => s.full === "email:d-fail@example.com").length === 1, "④a 直调重试仅补投失败目标(0 重复)");

  // 4b: deliverMulti 带 OutputDoc.refs(#282 + #289 闭环)
  const mTargets = ["im:u3", "email:ops3@example.com", "webhook:audit3"];
  failTargets.add("webhook:audit3");
  const subM = engine.submit({ text: "deliverMulti 产物", user: "alice", channel: "im:u3", deliverTargets: mTargets });
  const docRef = "reports/multi/summary.md";
  const doc = {
    version: 1,
    format: "report",
    docId: "doc-multi-1",
    blocks: [{ type: "Text", id: "b1", text: "多目标扇出正文" }],
    final: true,
    refs: [{ artifactRef: docRef, target: "", sha256: sha("summary-body"), scope: "scope:ops" }],
  };
  const r1 = await channels.deliverMulti(mTargets, doc, { ticketId: subM.ticketId, assignmentId: subM.assignmentId });
  ok(
    r1.find((x) => x.target === "im:u3")?.status === "delivered" &&
      r1.find((x) => x.target === "email:ops3@example.com")?.status === "delivered" &&
      r1.find((x) => x.target === "webhook:audit3")?.status === "failed",
    `④b deliverMulti 逐目标回报结果(${JSON.stringify(r1.map((x) => [x.target, x.status]))})`,
  );
  ok(
    JSON.stringify([...targetsForArtifact(engine.db, docRef)].sort()) === JSON.stringify(["email:ops3@example.com", "im:u3"]),
    "④b deliverMulti 仅给成功目标落 report_artifact.target",
  );
  failTargets.delete("webhook:audit3");
  const r2 = await channels.deliverMulti(mTargets, doc, { ticketId: subM.ticketId, assignmentId: subM.assignmentId });
  ok(
    r2.find((x) => x.target === "im:u3")?.status === "skipped" &&
      r2.find((x) => x.target === "email:ops3@example.com")?.status === "skipped" &&
      r2.find((x) => x.target === "webhook:audit3")?.status === "delivered",
    "④b deliverMulti 重放跳过已成功目标,只补投失败目标",
  );
  ok(
    JSON.stringify([...targetsForArtifact(engine.db, docRef)].sort()) === JSON.stringify([...mTargets].sort()),
    "④b 补投后 targetsForArtifact 齐 3 目标",
  );
  ok(listArtifactLinks(engine.db, { artifactRef: docRef }).length === 3, "④b report_artifact 行数与 3 目标一致(无冗余重复行)");
}

// ================= ⑤ 老库 im_notify 无损迁移到复合主键 (ticket_id, assignment_id, target) =================
console.log("⑤ 老库 im_notify 加法迁移(保留既有行 + 回填 target + 复合主键生效)");
{
  const oldDb = openDb(join(box, "legacy.db"));
  // 模拟升级前老表(无 target 列,旧 PK = (ticket_id, assignment_id))
  oldDb.$client.exec("DROP TABLE im_notify");
  oldDb.$client.exec(
    "CREATE TABLE im_notify(ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, sent_ts TEXT, claim_ts TEXT, PRIMARY KEY(ticket_id, assignment_id))",
  );
  const ts = new Date().toISOString();
  oldDb.$client
    .prepare("INSERT INTO ticket(id, created_ts, updated_ts, stage, title, brief, user, channel) VALUES(?,?,?,?,?,?,?,?)")
    .run("tkt-old", ts, ts, "ready", "老票", "老票正文", "alice", "im:legacy-u1");
  oldDb.$client
    .prepare("INSERT INTO im_notify(ticket_id, assignment_id, sent_ts, claim_ts) VALUES(?,?,?,?)")
    .run("tkt-old", "asg-old", ts, ts);

  ensureImNotifyTable(oldDb);
  const cols = oldDb.$client.prepare("PRAGMA table_info(im_notify)").all();
  const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  ok(JSON.stringify(pkCols) === JSON.stringify(["ticket_id", "assignment_id", "target"]), `⑤迁移后复合主键 = (ticket_id, assignment_id, target)(got ${pkCols.join(",")})`);
  const migrated = oldDb.$client.prepare("SELECT * FROM im_notify WHERE ticket_id = ?").all("tkt-old");
  ok(migrated.length === 1 && migrated[0].target === "im:legacy-u1" && migrated[0].sent_ts === ts, "⑤老行保留且从 ticket.channel 回填 target");
  // 同 (ticket_id, assignment_id) 写入第二个目标不再冲突
  oldDb.$client
    .prepare("INSERT INTO im_notify(ticket_id, assignment_id, target, sent_ts, claim_ts) VALUES(?,?,?,?,?)")
    .run("tkt-old", "asg-old", "email:legacy@example.com", ts, ts);
  ok(oldDb.$client.prepare("SELECT COUNT(*) AS c FROM im_notify WHERE ticket_id = ?").get("tkt-old").c === 2, "⑤迁移后同派遣支持多目标共存");
  // resolveDeliverTargets 去重与单目标回退
  ok(
    JSON.stringify(resolveDeliverTargets({ channel: "im:a", deliver_targets: ["im:a", "email:b", "im:a", " "] })) === JSON.stringify(["im:a", "email:b"]),
    "⑤resolveDeliverTargets 去重与空白清洗",
  );
  ok(JSON.stringify(resolveDeliverTargets({ channel: "im:only", deliver_targets: null })) === JSON.stringify(["im:only"]), "⑤无 deliver_targets 回退单目标 channel");
  oldDb.$client.close();
}

engine.stopLoop();
engine.db.$client.close();
rmSync(box, { recursive: true, force: true });
console.log(failed === 0 ? `\nmulti-target-deliver-test: OK (${passed} passed)` : `\nmulti-target-deliver-test: ${failed} FAIL (${passed} passed)`);
if (failed > 0) process.exit(1);
