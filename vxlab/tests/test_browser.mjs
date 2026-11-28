// DOM 级集成测试：在 jsdom 中加载真实页面（由本地 Flask 提供），用可控
// fetch 复现“翻步 + 试发”的倒序回包、断网恢复与参数报错。
//
// 运行（需要 jsdom，仓库本身保持零运行时依赖）：
//   npm install --prefix /tmp/jsdom-env --cache /tmp/npm-cache jsdom
//   NODE_PATH=/tmp/jsdom-env/node_modules BASE=http://127.0.0.1:8000 \
//     node tests/test_browser.mjs
//
// 不装 jsdom 时本文件以退出码 0 跳过，避免污染纯引擎自测。
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

let JSDOM;
try {
  // ESM 动态 import 不解析 NODE_PATH，直接按绝对路径找 jsdom 的入口文件。
  const candidates = (process.env.NODE_PATH || "/tmp/jsdom-env/node_modules")
    .split(":")
    .filter(Boolean)
    .map((p) => path.resolve(p, "jsdom", "lib", "api.js"));
  const entry = candidates.find((p) => fs.existsSync(p));
  if (!entry) throw new Error("jsdom not found in NODE_PATH");
  ({ JSDOM } = await import(url.pathToFileURL(entry).href));
} catch (err) {
  console.log("skip: jsdom 未安装（见文件头运行说明）");
  process.exit(0);
}

const BASE = process.env.BASE || "http://127.0.0.1:8000";
const here = path.dirname(url.fileURLToPath(import.meta.url));
const root = path.join(here, "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = pred();
      if (last) return last;
    } catch (_) {
      /* DOM 尚未就绪 */
    }
    await sleep(25);
  }
  throw new Error(`waitFor 超时，最后值: ${String(last)}`);
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const html = await (await fetch(`${BASE}/`)).text();
// 去掉外部 script 标签，改为在 jsdom 内按序 eval（便于 beforeParse 注入 fetch）
const strippedHtml = html.replace(/<script src=[^>]*><\/script>/g, "");
const coordSrc = fs.readFileSync(path.join(root, "app", "static", "coord.js"), "utf8");
const appSrc = fs.readFileSync(path.join(root, "app", "static", "app.js"), "utf8");

function makeWindow() {
  const held = [];
  const state = { mode: "pass", held, calls: [] };
  // jsdom 页面默认位于 about:blank，Node 内置 fetch 无法解析相对 URL，
  // 这里统一补成绝对地址（真实浏览器会按页面源自动解析，不受影响）。
  const abs = (u) => new URL(String(u), `${BASE}/`).href;
  const dom = new JSDOM(strippedHtml, {
    url: `${BASE}/`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = (u) => {
        const target = abs(u);
        state.calls.push(target);
        if (state.mode === "fail") {
          return Promise.reject(new Error("network down"));
        }
        if (state.mode === "fail500") {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: async () => ({ error: "server boom" }),
          });
        }
        if (state.mode === "hold") {
          return new Promise((resolve, reject) => held.push({ target, resolve, reject }));
        }
        return fetch(target); // 透传到真实 Flask
      };
    },
  });
  const { window } = dom;
  window.eval(coordSrc);
  window.eval(appSrc);
  return { window, state };
}
const releaseHeld = async (entry) => entry.resolve(await fetch(entry.target));

// ---------------------------------------------------------------------------
// 场景 1：原始缺陷复现——第 0 步翻到第 1 步并改试 VNI 200，回包倒序
// ---------------------------------------------------------------------------
{
  const { window, state } = makeWindow();
  const doc = window.document;
  await waitFor(() => doc.getElementById("step-title").textContent.includes("步骤 0"));

  state.mode = "hold";
  doc.getElementById("in-vni").value = "200";
  doc.getElementById("in-mac").value = "00:1a:2b:3c:4d:5e";
  doc.getElementById("btn-next").click(); // 代际 N：步 1 + VNI100（自动携带旧参数）
  doc.getElementById("probe-form").dispatchEvent(
    new window.Event("submit", { cancelable: true, bubbles: true })
  ); // 代际 N+1：步 1 + VNI200（最后提交）
  await sleep(50);
  assert(state.held.length === 4, `应挂起 4 个请求，实际 ${state.held.length}`);

  // 倒序释放：最新代际先回，最旧代际最后回（且让旧 probe 失败一次）
  const [s0, p0, s1, p1] = state.held;
  await releaseHeld(p1);
  await releaseHeld(s1);
  await sleep(30);
  p0.reject(new Error("stale error")); // 旧代际报错必须被丢弃
  await releaseHeld(s0);
  state.mode = "pass";
  await sleep(80);

  const label = doc.getElementById("step-label").textContent;
  const head = doc.getElementById("probe-results").textContent;
  const attach = doc.getElementById("attach-body").textContent;
  assert(label === "步骤 1 / 6", `导航停在: ${label}`);
  assert(head.includes("VNI 200"), `试发结论不是 VNI200: ${head.slice(0, 120)}`);
  assert(head.includes("leaf1"), "VNI200 的 vm-blue 仍应投递 leaf1");
  assert(attach.includes("leaf4"), "接入表应是步 1（vm-red 在 leaf4）");
  assert(doc.getElementById("net-banner").hidden, "过期报错不应显示失败横幅");
  console.log("ok 1 - 倒序回包后页面稳定在 步骤1 + VNI200，旧报错被丢弃");
  window.close();
}

// ---------------------------------------------------------------------------
// 场景 2：等待回包期间连续翻步；最终只呈现最后选中的步骤
// ---------------------------------------------------------------------------
{
  const { window, state } = makeWindow();
  const doc = window.document;
  await waitFor(() => doc.getElementById("step-label").textContent.includes("步骤 0"));

  state.mode = "hold";
  doc.getElementById("btn-next").click();
  doc.getElementById("btn-next").click();
  doc.getElementById("btn-next").click(); // 连续翻到步 3，均未回包
  await sleep(50);
  assert(state.held.length === 6, `应挂起 6 个请求，实际 ${state.held.length}`);
  // 任意顺序释放全部请求
  for (const entry of state.held) await releaseHeld(entry);
  state.mode = "pass";
  await waitFor(() => doc.getElementById("step-label").textContent === "步骤 3 / 6");
  const head = doc.getElementById("probe-results").textContent;
  assert(head.includes("步骤 3"), `结论头应标记步骤 3: ${head.slice(0, 100)}`);
  assert(doc.getElementById("req-status").textContent === "就绪", "请求结束状态应回到就绪");
  console.log("ok 2 - 等待期间连续翻步，落地的只有最后选中的步骤 3");
  window.close();
}

// ---------------------------------------------------------------------------
// 场景 3：取数硬失败 → 提示重试并恢复完整结果 → 重试从恢复步重新取数
// ---------------------------------------------------------------------------
{
  const { window, state } = makeWindow();
  const doc = window.document;
  await waitFor(() => doc.getElementById("probe-results").textContent.includes("步骤 0"));

  state.mode = "fail";
  doc.getElementById("btn-next").click();
  await waitFor(() => !doc.getElementById("net-banner").hidden);
  const banner = doc.getElementById("net-banner").textContent;
  assert(banner.includes("取数失败") && banner.includes("重试"), `横幅文案不对: ${banner}`);
  assert(banner.includes("步骤 0"), "应提示已恢复步骤 0");
  assert(doc.getElementById("step-label").textContent === "步骤 0 / 6", "视图应恢复到步 0");
  assert(
    doc.getElementById("probe-results").textContent.includes("步骤 0"),
    "试发结论应恢复为步 0 的完整结果"
  );

  // 500 也算硬失败
  state.mode = "fail500";
  doc.getElementById("btn-retry").click();
  await sleep(80);
  assert(!doc.getElementById("net-banner").hidden, "500 后仍应显示失败横幅");
  assert(doc.getElementById("step-label").textContent === "步骤 0 / 6", "500 后仍停留在恢复步");

  state.mode = "pass";
  doc.getElementById("btn-retry").click();
  await waitFor(() => doc.getElementById("step-label").textContent === "步骤 0 / 6");
  await sleep(50);
  assert(doc.getElementById("net-banner").hidden, "重试成功后横幅应消失");
  // 恢复后下一次翻步从步 0 出发
  doc.getElementById("btn-next").click();
  await waitFor(() => doc.getElementById("step-label").textContent === "步骤 1 / 6");
  console.log("ok 3 - 断网/500 提示重试并恢复步 0，重试与后续翻步从该步开始");
  window.close();
}

// ---------------------------------------------------------------------------
// 场景 4：试发参数有误 → 停留所选步骤并随资料显示本次错误；不污染完整结果
// ---------------------------------------------------------------------------
{
  const { window } = makeWindow();
  const doc = window.document;
  await waitFor(() => doc.getElementById("step-label").textContent.includes("步骤 0"));

  doc.getElementById("in-vni").value = "99999999";
  doc.getElementById("in-mac").value = "zz";
  doc.getElementById("probe-form").dispatchEvent(
    new window.Event("submit", { cancelable: true, bubbles: true })
  );
  await waitFor(() => doc.getElementById("probe-results").textContent.includes("参数有误"));
  const errBox = doc.getElementById("probe-results").textContent;
  assert(errBox.includes("VNI") && errBox.includes("99999999"), `错误文案不对: ${errBox}`);
  assert(doc.getElementById("step-label").textContent === "步骤 0 / 6", "参数错误时切到/保持所选步骤 0");
  assert(doc.getElementById("net-banner").hidden, "参数 400 不应走取数失败横幅");
  assert(doc.getElementById("step-title").textContent.length > 0, "步骤资料仍应展示");

  // 参数错误后先提交修正后的参数（翻步只携带“最后提交”的值）
  doc.getElementById("in-vni").value = "100";
  doc.getElementById("in-mac").value = "00:1a:2b:3c:4d:5e";
  doc.getElementById("probe-form").dispatchEvent(
    new window.Event("submit", { cancelable: true, bubbles: true })
  );
  await waitFor(
    () => !doc.getElementById("probe-results").textContent.includes("参数有误")
  );
  assert(
    doc.getElementById("probe-results").textContent.includes("VNI 100"),
    "重新试发后应展示 VNI100 的完整结论"
  );

  // 再翻步：携带最后提交的正确参数，展示步骤 1 的完整排查视图
  doc.getElementById("btn-next").click();
  await waitFor(() => doc.getElementById("step-label").textContent === "步骤 1 / 6");
  assert(
    doc.getElementById("probe-results").textContent.includes("步骤 1"),
    "新试发结论应属于步骤 1"
  );
  console.log("ok 4 - 参数 400 随步 0 资料展示，重新提交并翻步后恢复完整排查视图");
  window.close();
}

// ---------------------------------------------------------------------------
// 场景 5：首次加载即失败（无历史结果）→ 仅提示重试，重试成功后展示
// ---------------------------------------------------------------------------
{
  // 默认 fail 的窗口：app.js 加载即发起的步 0 请求直接断网
  const dom2 = new JSDOM(strippedHtml, {
    url: `${BASE}/`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = () => Promise.reject(new Error("connect refused"));
    },
  });
  const w2 = dom2.window;
  w2.eval(coordSrc);
  w2.eval(appSrc);
  await waitFor(() => !w2.document.getElementById("net-banner").hidden);
  assert(
    w2.document.getElementById("net-banner").textContent.includes("重试成功前页面保持空白"),
    "无历史结果时应说明无完整结果可恢复"
  );
  w2.close();
  console.log("ok 5 - 首次加载失败仅提示重试，不误恢复任何步骤");
}

console.log("\n全部 DOM 集成场景通过");
