// 协调器 VxlabCoord 的并发自测（Node 内置 test runner，无第三方依赖）。
// 运行：node --test tests/test_coord.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import vm from "node:vm";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "..", "app", "static", "coord.js"), "utf8");
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);
const { createCoordinator } = sandbox.VxlabCoord;

const F0 = { vni: "100", mac: "00:1a:2b:3c:4d:5e" };
const F1 = { vni: "200", mac: "00:1a:2b:3c:4d:5e" };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHarness(maxStep = 6) {
  const stepDefs = [];
  const probeDefs = [];
  const stepCalls = [];
  const probeCalls = [];
  const views = [];
  const probeErrors = [];
  const fetchErrors = [];
  const statuses = [];

  const coord = createCoordinator({
    maxStep,
    initialStep: 0,
    initialForm: { ...F0 },
    requestStep: (idx) => {
      stepCalls.push(idx);
      const d = deferred();
      stepDefs.push(d);
      return d.promise;
    },
    requestProbe: (idx, form) => {
      probeCalls.push({ idx, ...form });
      const d = deferred();
      probeDefs.push(d);
      return d.promise;
    },
    onView: (v) => views.push(v),
    onProbeError: (e) => probeErrors.push(e),
    onFetchError: (e) => fetchErrors.push(e),
    onStatus: (s) => statuses.push(s),
  });
  return {
    coord,
    stepDefs,
    probeDefs,
    stepCalls,
    probeCalls,
    views,
    probeErrors,
    fetchErrors,
    statuses,
    stepData: (i) => ({ index: i, title: `s${i}` }),
    probeData: (i, form) => ({ step: i, ...form, results: [] }),
    apiError: (msg) => Object.assign(new Error(msg), { apiError: true }),
    flush: () => new Promise((r) => setImmediate(r)),
  };
}

test("倒序回包：旧代际的结果与报错一律丢弃，资料与结论同代际落地", async () => {
  const h = makeHarness();
  h.coord.navigate(0); // 代际 1
  h.coord.navigate(1); // 代际 2（回包尚未返回期间继续翻步）
  assert.equal(h.stepCalls.join(","), "0,1");

  // 代际 2 先完整回包
  h.stepDefs[1].resolve(h.stepData(1));
  h.probeDefs[1].resolve(h.probeData(1, F0));
  await h.flush();

  // 代际 1 后回包（模拟网络倒序），且一条是报错
  h.stepDefs[0].resolve(h.stepData(0));
  h.probeDefs[0].reject(new Error("stale failure"));
  await h.flush();

  assert.equal(h.views.length, 1);
  assert.equal(h.views[0].step, 1);
  assert.equal(h.views[0].form.vni, F0.vni);
  assert.equal(h.views[0].form.mac, F0.mac);
  assert.equal(h.fetchErrors.length, 0); // 过期报错不提示
  assert.equal(h.coord.busy, false);
});

test("代际交叉落地：先回的旧腿不得触发半成品渲染", async () => {
  const h = makeHarness();
  h.coord.navigate(0);
  h.coord.navigate(1);

  h.stepDefs[0].resolve(h.stepData(0)); // 旧代际一条腿先回
  h.stepDefs[1].resolve(h.stepData(1)); // 新代际步骤腿
  h.probeDefs[1].resolve(h.probeData(1, F0)); // 新代际试发腿 → 唯一视图
  await h.flush();
  h.probeDefs[0].resolve(h.probeData(0, F0)); // 旧代际最后回
  await h.flush();

  assert.deepEqual(h.views.map((v) => v.step), [1]);
  assert.equal(h.coord.current, 1);
});

test("试发只采用最后提交的 VNI/MAC；翻步与重试都从最近选中步骤出发", async () => {
  const h = makeHarness();
  h.coord.navigate(2);
  h.stepDefs[0].resolve(h.stepData(2));
  h.probeDefs[0].resolve(h.probeData(2, F0));
  await h.flush();
  assert.deepEqual(h.probeCalls[0], { idx: 2, ...F0 });

  h.coord.probe({ ...F1 }); // 在步骤 2 改试 VNI 200
  assert.equal(h.coord.lastForm.vni, "200");
  h.stepDefs[1].resolve(h.stepData(2));
  h.probeDefs[1].resolve(h.probeData(2, F1));
  await h.flush();
  assert.deepEqual(h.probeCalls[1], { idx: 2, ...F1 });
  assert.equal(h.views[1].form.vni, F1.vni);
  assert.equal(h.views[1].form.mac, F1.mac);

  h.coord.navigate(3); // 翻步自动携带最后提交的 VNI 200
  assert.equal(h.probeCalls[2].idx, 3);
  assert.equal(h.probeCalls[2].vni, F1.vni);
  assert.equal(h.probeCalls[2].mac, F1.mac);
  h.stepDefs[2].resolve(h.stepData(3));
  h.probeDefs[2].resolve(h.probeData(3, F1));
  await h.flush();
  assert.equal(h.views[2].step, 3);
});

test("取数硬失败且已有完整结果：恢复该步与结果，后续操作从恢复步开始", async () => {
  const h = makeHarness();
  h.coord.navigate(0);
  h.stepDefs[0].resolve(h.stepData(0));
  h.probeDefs[0].resolve(h.probeData(0, F0));
  await h.flush();

  h.coord.navigate(1); // 试发腿硬失败（断网 / 5xx）
  h.stepDefs[1].resolve(h.stepData(1));
  h.probeDefs[1].reject(new Error("network down"));
  await h.flush();

  assert.equal(h.fetchErrors.length, 1);
  assert.equal(h.fetchErrors[0].message, "network down");
  assert.ok(h.fetchErrors[0].restored);
  assert.equal(h.fetchErrors[0].restored.step, 0);
  // 恢复渲染：最后一个视图回到步骤 0
  assert.equal(h.views[h.views.length - 1].step, 0);
  assert.equal(h.coord.current, 0);

  h.coord.retry(); // 从恢复后的步骤 0 重新取数
  assert.equal(h.stepCalls[h.stepCalls.length - 1], 0);
  h.stepDefs[2].resolve(h.stepData(0));
  h.probeDefs[2].resolve(h.probeData(0, F0));
  await h.flush();
  assert.equal(h.views[h.views.length - 1].step, 0);
  assert.equal(h.fetchErrors.length, 1); // 成功后不再追加失败提示
});

test("首次加载即硬失败：无结果可恢复，提示重试且重试成功后正常展示", async () => {
  const h = makeHarness();
  h.coord.navigate(0);
  h.stepDefs[0].reject(new Error("connect refused"));
  h.probeDefs[0].reject(new Error("connect refused"));
  await h.flush();

  // 两条腿齐了才通知一次失败，且无任何视图落地
  assert.equal(h.fetchErrors.length, 1);
  assert.equal(h.fetchErrors[0].restored, null);
  assert.equal(h.views.length, 0);
  assert.equal(h.coord.current, 0);

  h.coord.retry();
  h.stepDefs[1].resolve(h.stepData(0));
  h.probeDefs[1].resolve(h.probeData(0, F0));
  await h.flush();
  assert.equal(h.views.length, 1);
  assert.equal(h.views[0].step, 0);
});

test("试发参数 400：切到所选步骤并随资料显示本次错误，不覆盖完整结果", async () => {
  const h = makeHarness();
  h.coord.navigate(0);
  h.stepDefs[0].resolve(h.stepData(0));
  h.probeDefs[0].resolve(h.probeData(0, F0));
  await h.flush();

  const bad = { vni: "99999999", mac: "zz" };
  h.coord.probe(bad);
  h.stepDefs[1].resolve(h.stepData(0));
  h.probeDefs[1].reject(h.apiError("VNI out of range: 99999999"));
  await h.flush();

  assert.equal(h.probeErrors.length, 1);
  assert.equal(h.probeErrors[0].step, 0);
  assert.equal(h.probeErrors[0].form.vni, bad.vni);
  assert.equal(h.probeErrors[0].form.mac, bad.mac);
  assert.equal(h.probeErrors[0].message, "VNI out of range: 99999999");
  assert.ok(h.probeErrors[0].stepData);
  assert.equal(h.fetchErrors.length, 0);

  // 之后发生硬失败，恢复的是上一个完整结果（F0），而不是错误视图
  h.coord.navigate(1);
  h.stepDefs[2].reject(new Error("offline"));
  h.probeDefs[2].reject(new Error("offline"));
  await h.flush();
  assert.equal(h.fetchErrors[0].restored.step, 0);
  assert.equal(h.fetchErrors[0].restored.form.vni, F0.vni);
  assert.equal(h.fetchErrors[0].restored.form.mac, F0.mac);
});

test("步骤接口 API 错误按取数失败处理并可恢复", async () => {
  const h = makeHarness();
  h.coord.navigate(0);
  h.stepDefs[0].resolve(h.stepData(0));
  h.probeDefs[0].resolve(h.probeData(0, F0));
  await h.flush();

  h.coord.navigate(1);
  h.stepDefs[1].reject(h.apiError("step 越界"));
  h.probeDefs[1].resolve(h.probeData(1, F0));
  await h.flush();
  assert.equal(h.probeErrors.length, 0);
  assert.equal(h.fetchErrors.length, 1);
  assert.equal(h.fetchErrors[0].restored.step, 0);
});

test("等待回包期间可连续操作，请求状态 busy 正确翻转，越界导航被夹取", async () => {
  const h = makeHarness(6);
  h.coord.navigate(99);
  assert.equal(h.stepCalls.at(-1), 6); // 夹到末步
  h.coord.navigate(-3);
  assert.equal(h.stepCalls.at(-1), 0); // 夹到首步

  h.coord.navigate(4);
  assert.equal(h.coord.busy, true);
  h.coord.navigate(5); // 不等待，立刻再翻
  assert.equal(h.stepCalls.at(-1), 5);
  for (const d of h.stepDefs) d.resolve(h.stepData(0));
  for (const d of h.probeDefs) d.resolve(h.probeData(0, F0));
  await h.flush();
  assert.equal(h.coord.busy, false);
  assert.equal(h.statuses.at(-1).busy, false);
  assert.equal(h.coord.current, 5);
});
