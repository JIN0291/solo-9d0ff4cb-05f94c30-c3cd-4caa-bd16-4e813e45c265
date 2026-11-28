/* Offline VXLAN/EVPN troubleshooting SPA — vanilla JS, no dependencies.
 *
 * 本文件只负责 DOM 渲染与事件接线；翻步 / 试发的并发、过期回包丢弃与失败
 * 恢复全部在 coord.js 的 VxlabCoord 协调器中完成（可独立单测）。
 */
(function () {
  "use strict";

  const META = window.STEPS_META;
  const SCENARIO = window.SCENARIO;
  const VTEP_MAP = Object.fromEntries(SCENARIO.vteps.map((v) => [v.id, v]));
  const INITIAL_FORM = { vni: "100", mac: "00:1a:2b:3c:4d:5e" };

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));

  // --------------------------------------------------------------------------
  // navigation chrome
  // --------------------------------------------------------------------------

  const select = $("step-select");
  META.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.index;
    opt.textContent = `${s.index} · ${s.title}`;
    select.appendChild(opt);
  });

  function syncNav(idx) {
    select.value = idx;
    $("step-label").textContent = `步骤 ${idx} / ${META.length - 1}`;
  }

  function syncForm(form) {
    // 视图落地时，输入框与“最后提交”的参数保持一致（含快速填入按钮）。
    $("in-vni").value = form.vni;
    $("in-mac").value = form.mac;
  }

  // --------------------------------------------------------------------------
  // fetch helpers —— 400 类试发参数错误标记为 apiError，交给协调器按规则处理
  // --------------------------------------------------------------------------

  async function getJSON(url) {
    let resp;
    try {
      resp = await fetch(url);
    } catch (err) {
      throw new Error(`网络请求失败（${url.split("?")[0]}）：${err.message || err}`);
    }
    let data = null;
    try {
      data = await resp.json();
    } catch (_) {
      /* 非 JSON 响应按下方状态码处理 */
    }
    if (!resp.ok) {
      const err = new Error(
        (data && data.error) || `服务器返回 ${resp.status}`
      );
      // 试发 / 步骤接口的业务级 4xx：属于可随资料展示的“本次错误”，
      // 与断网、5xx 等硬失败区分开。
      err.apiError = resp.status === 400 || resp.status === 404;
      throw err;
    }
    return data;
  }

  const requestStep = (idx) => getJSON(`/api/steps/${idx}`);
  const requestProbe = (idx, form) =>
    getJSON(
      `/api/probe?step=${idx}&vni=${encodeURIComponent(form.vni)}` +
        `&mac=${encodeURIComponent(form.mac)}`
    );

  // --------------------------------------------------------------------------
  // failure banner
  // --------------------------------------------------------------------------

  function showBanner(html) {
    $("net-banner").innerHTML = html;
    $("net-banner").hidden = false;
  }
  function clearBanner() {
    $("net-banner").hidden = true;
    $("net-banner").innerHTML = "";
  }

  function showFetchError({ message, restored }) {
    const suffix = restored
      ? `已恢复步骤 <strong>${restored.step}</strong> 与该步的完整排查结果，` +
        "下一次翻步或试发将从该步开始。"
      : "当前还没有可展示的完整排查结果，重试成功前页面保持空白。";
    showBanner(
      `<span>取数失败：${esc(message)}。${suffix}</span>` +
        `<button type="button" id="btn-retry" class="retry-btn">重试</button>`
    );
    $("btn-retry").addEventListener("click", () => {
      clearBanner();
      coord.retry();
    });
  }

  // --------------------------------------------------------------------------
  // step rendering
  // --------------------------------------------------------------------------

  function renderStep(step) {
    syncNav(step.index);
    $("step-title").textContent = step.title;
    $("step-narrative").textContent = step.narrative;

    // actual attachment
    const body = $("attach-body");
    body.innerHTML = "";
    if (step.attachment.length === 0) {
      body.innerHTML = `<tr><td colspan="3" class="empty">（无接入记录）</td></tr>`;
    }
    step.attachment.forEach((a) => {
      const tr = document.createElement("tr");
      tr.innerHTML =
        `<td>${a.vni}</td><td><code>${esc(a.mac)}</code></td>` +
        `<td><strong>${esc(a.vtep)}</strong> <span class="dim">${esc(VTEP_MAP[a.vtep]?.ip || "")}</span></td>`;
      body.appendChild(tr);
    });

    $("attach-log").innerHTML = step.attachment_log
      .map(
        (l) => `<div class="tl-item ${l.action}">
          <span class="tl-step">步${l.step}</span>
          <span class="badge ${l.action}">${l.action === "attached" ? "接入" : "断开"}</span>
          VNI ${l.vni} · <code>${esc(l.mac)}</code>
          ${l.before ? `离开 ${esc(l.before)}` : ""}
          ${l.after ? `→ 接入 ${esc(l.after)}` : "→ （未接入）"}
        </div>`
      )
      .join("");

    // RIBs
    $("ribs").innerHTML = step.vteps
      .map((v) => {
        const routes = step.ribs[v.id] || [];
        const rows = routes.length
          ? routes
              .map(
                (r) => `<tr>
                    <td>${r.vni}</td>
                    <td><code>${esc(r.mac)}</code></td>
                    <td>${esc(r.origin)}</td>
                    <td>${r.seq}</td>
                    <td class="dim">步${r.received_step}</td>
                  </tr>`
              )
              .join("")
          : `<tr><td colspan="5" class="empty">（RIB 为空）</td></tr>`;
        return `<div class="rib-block">
            <h3>${esc(v.id)} <span class="dim">${esc(v.ip)}</span></h3>
            <table class="data">
              <thead><tr><th>VNI</th><th>MAC</th><th>通告来源</th><th>移动序号</th><th>学习步</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`;
      })
      .join("");

    // per-VTEP events of this step
    $("events").innerHTML = step.vteps
      .map((v) => {
        const evs = step.events[v.id] || [];
        if (!evs.length) return "";
        const items = evs
          .map((e) => {
            const cls = e.kind === "advertise" ? "adv" : "wd";
            const label = e.kind === "advertise" ? "通告" : "撤回";
            const effectMap = {
              installed: "新装入",
              updated: "更新（更高/同序号）",
              ignored_lower_seq: "忽略（序号更低）",
              withdrawn: "已撤回",
              no_match: "无匹配，忽略",
            };
            return `<li>
              <span class="badge ${cls}">${label}</span>
              VNI ${e.vni} · <code>${esc(e.mac)}</code> · 来源 ${esc(e.origin)}
              · seq ${e.seq} · <em>${esc(effectMap[e.effect] || e.effect)}</em>
            </li>`;
          })
          .join("");
        return `<div class="rib-block"><h3>${esc(v.id)} 收到的事件</h3><ul class="evlist">${items}</ul></div>`;
      })
      .filter(Boolean)
      .join("") || `<p class="empty">本步无 EVPN 控制面事件。</p>`;
  }

  // --------------------------------------------------------------------------
  // probe rendering
  // --------------------------------------------------------------------------

  function renderProbeError(view) {
    renderStep(view.stepData);
    syncForm(view.form);
    clearBanner();
    // 参数错误随所选步骤的资料一起展示；不产生结论，也不覆盖上一个完整结果。
    $("probe-results").innerHTML =
      `<div class="probe-error">步骤 ${view.step} 试发参数有误（VNI <code>${esc(view.form.vni)}</code>` +
      ` · MAC <code>${esc(view.form.mac)}</code>）：${esc(view.message)}</div>`;
  }

  function renderProbe(data) {
    const actualTxt = data.actual_vtep
      ? `${esc(data.actual_vtep)} 的 VNI ${data.vni}`
      : "该 (VNI, MAC) 当前无实际接入";
    const header = `<div class="probe-head">
        查询：步骤 <strong>${data.step}</strong> · VNI <strong>${data.vni}</strong>
        · MAC <code>${esc(data.mac)}</code>
        ｜数据面实际位置：<strong>${actualTxt}</strong>
      </div>`;
    const cards = data.results
      .map((r) => {
        const sel = r.selected_vtep
          ? `${esc(r.selected_vtep)}` +
            (r.selected_route
              ? ` <span class="dim">(seq ${r.selected_route.seq}，步${r.selected_route.received_step} 学到)</span>`
              : "")
          : `<span class="dim">无 — RIB 查空</span>`;
        const cls = r.delivered ? "ok" : "drop";
        const verdict = r.delivered
          ? `<span class="verdict ok">✔ 投递成功</span>`
          : `<span class="verdict drop">✘ 丢包：${esc(stageLabel(r.drop_stage))}</span>`;
        return `<div class="sender-card ${cls}">
            <h3>发端 ${esc(r.sender)} <span class="dim">${esc(VTEP_MAP[r.sender]?.ip || "")}</span></h3>
            <p>选中的目的 VTEP：${sel}</p>
            <p>${verdict}</p>
            <p class="detail">${esc(r.detail)}</p>
          </div>`;
      })
      .join("");
    $("probe-results").innerHTML = header + `<div class="sender-grid">${cards}</div>`;
  }

  function stageLabel(stage) {
    return {
      ingress_lookup_miss: "入向 RIB 查空（首个丢包环节：入端封装失败）",
      egress_vni_miss: "出端 VNI 接入查空（首个丢包环节：解封装后丢弃）",
    }[stage] || stage;
  }

  // --------------------------------------------------------------------------
  // coordinator wiring
  // --------------------------------------------------------------------------

  const coord = window.VxlabCoord.createCoordinator({
    maxStep: META.length - 1,
    initialStep: 0,
    initialForm: INITIAL_FORM,
    requestStep,
    requestProbe,
    onView({ step, form, stepData, probeData }) {
      clearBanner();
      renderStep(stepData);
      syncForm(form);
      renderProbe(probeData);
    },
    onProbeError: renderProbeError,
    onFetchError: showFetchError,
    onStatus({ busy }) {
      const el = $("req-status");
      el.textContent = busy ? "请求中…" : "就绪";
      el.classList.toggle("busy", busy);
    },
  });

  $("btn-first").addEventListener("click", () => coord.navigate(0));
  $("btn-prev").addEventListener("click", () => coord.navigate(coord.current - 1));
  $("btn-next").addEventListener("click", () => coord.navigate(coord.current + 1));
  $("btn-last").addEventListener("click", () => coord.navigate(META.length - 1));
  select.addEventListener("change", (e) => coord.navigate(Number(e.target.value)));
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.key === "ArrowLeft") coord.navigate(coord.current - 1);
    if (e.key === "ArrowRight") coord.navigate(coord.current + 1);
  });

  // 只有“提交”（试发按钮或快速填入）才更新最后使用的参数；输入框里未提交
  // 的内容不会泄漏到后续翻步请求中。
  $("probe-form").addEventListener("submit", (e) => {
    e.preventDefault();
    coord.probe({
      vni: $("in-vni").value.trim(),
      mac: $("in-mac").value.trim(),
    });
  });

  document.querySelectorAll(".chip").forEach((btn) =>
    btn.addEventListener("click", () => {
      $("in-vni").value = btn.dataset.vni;
      $("in-mac").value = btn.dataset.mac;
      coord.probe({ vni: btn.dataset.vni, mac: btn.dataset.mac });
    })
  );

  // initial load
  coord.navigate(0);
})();
