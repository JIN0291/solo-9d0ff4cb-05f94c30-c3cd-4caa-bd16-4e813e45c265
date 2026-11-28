/*
 * coord.js — 排障页“翻步 / 试发”请求代际协调器（无 DOM 依赖，可独立单测）。
 *
 * 解决的问题：
 *   翻步与试发都会各自发出“取步骤资料 + 取双发端试发结论”两个请求，回包顺序
 *   不可控。旧实现里先发出的旧请求后返回时，会把旧步骤 / 旧 VNI 的结论贴到
 *   页面上，覆盖用户最新选择（例如从第 0 步翻到第 1 步并改试 VNI 200，页面
 *   可能先闪现第 0 步的 VNI 200 结论，随后又被旧的 VNI 100 回包覆盖）。
 *
 * 规则：
 *   1. 每次翻步或试发都开启一个代际（generation），代际号单调递增；
 *      只有最新代际的回包允许落地渲染，旧代际的回包与报错一律丢弃。
 *   2. 两种操作都从“最近选中的步骤”出发；等待回包期间仍可继续翻步 / 试发。
 *   3. 同代际的步骤资料（接入表、RIB、事件）与双发端试发结论必须一起落地，
 *      参数采用最后一次提交的 VNI / MAC。
 *   4. 取数失败（网络错误、5xx 等硬失败）时提示重试；若此前已有完整排查
 *      结果，则恢复该步与结果，下一次翻步 / 试发从恢复后的步骤开始。
 *   5. 试发参数被后端判错（HTTP 400，Error.apiError === true）时，切到所选
 *      步骤并随该步资料显示本次错误；该视图不算完整结果，不覆盖 lastGood。
 */
(function (global) {
  "use strict";

  function createCoordinator(cfg) {
    const {
      maxStep,
      requestStep,   // (idx) => Promise<stepData>，失败时 reject Error
      requestProbe,  // (idx, form) => Promise<probeData>
      onView,        // 完整视图：同一步的资料 + 双发端结论一起渲染
      onProbeError,  // 试发参数报错：随所选步骤资料展示本次错误
      onFetchError,  // 取数硬失败：提示重试，必要时恢复上一个完整视图
      onStatus,      // ({busy, current, lastForm}) 状态变化通知
    } = cfg;

    const initialForm = { ...cfg.initialForm };
    let generation = 0;
    let current = cfg.initialStep || 0;
    let lastForm = { ...initialForm };
    let lastGood = null; // {step, form, stepData, probeData}
    let inFlight = 0;    // 尚未 settle 的请求腿数（含已过期代际）

    function emitStatus() {
      if (onStatus) {
        onStatus({ busy: inFlight > 0, current, lastForm: { ...lastForm } });
      }
    }

    function start(kind, idx, form) {
      const id = ++generation;
      const params = { ...form };
      const pending = {
        id,
        kind,
        idx,
        form: params,
        step: null,
        probe: null,
        stepErr: null,
        probeErr: null,
      };
      inFlight += 2;
      emitStatus();

      requestStep(idx).then(
        (data) => {
          if (id === generation) {
            pending.step = data;
            settle(pending);
          } else {
            finishLeg(); // 过期代际的回包：只计数，不落地
          }
        },
        (err) => {
          if (id === generation) {
            pending.stepErr = err;
            settle(pending);
          } else {
            finishLeg();
          }
        }
      );

      requestProbe(idx, params).then(
        (data) => {
          if (id === generation) {
            pending.probe = data;
            settle(pending);
          } else {
            finishLeg();
          }
        },
        (err) => {
          if (id === generation) {
            pending.probeErr = err;
            settle(pending);
          } else {
            finishLeg();
          }
        }
      );
    }

    function finishLeg() {
      inFlight = Math.max(0, inFlight - 1);
      emitStatus();
    }

    function restoreLastGood() {
      if (!lastGood) return null;
      current = lastGood.step;
      onView({
        step: lastGood.step,
        form: { ...lastGood.form },
        stepData: lastGood.stepData,
        probeData: lastGood.probeData,
      });
      return lastGood;
    }

    function settle(p) {
      finishLeg(); // 本腿先计数
      if (p.id !== generation) return;
      const stepDone = p.step || p.stepErr;
      const probeDone = p.probe || p.probeErr;
      if (!stepDone || !probeDone) return; // 等另一条腿

      const hardStepError = p.stepErr && !p.stepErr.apiError;
      const hardProbeError = p.probeErr && !p.probeErr.apiError;

      if (hardStepError || hardProbeError) {
        // 网络断开 / 5xx 等：提示重试；有完整结果则恢复该步与结果。
        const err = p.stepErr || p.probeErr;
        const restored = restoreLastGood();
        onFetchError({ message: err.message, restored });
        return;
      }

      if (p.stepErr) {
        // 步骤接口本身返回 API 级错误（如越界 404），没有资料可展示。
        const restored = restoreLastGood();
        onFetchError({ message: p.stepErr.message, restored });
        return;
      }

      if (p.probeErr) {
        // 试发参数有误：切到所选步骤，随资料显示本次错误（不覆盖 lastGood）。
        onProbeError({
          step: p.idx,
          form: { ...p.form },
          message: p.probeErr.message,
          stepData: p.step,
        });
        return;
      }

      // 成功：接入表、RIB、双发端结论按同一步一起更新。
      onView({
        step: p.idx,
        form: { ...p.form },
        stepData: p.step,
        probeData: p.probe,
      });
      lastGood = {
        step: p.idx,
        form: { ...p.form },
        stepData: p.step,
        probeData: p.probe,
      };
    }

    return {
      /** 翻步：从最近选中的步骤切到 idx，并自动带上最后提交的试发参数。 */
      navigate(idx) {
        const clamped = Math.max(0, Math.min(maxStep, Math.trunc(idx)));
        current = clamped;
        start("nav", clamped, lastForm);
      },
      /** 试发：记录最后提交的 VNI/MAC，从当前选中步骤发起。 */
      probe(form) {
        lastForm = { ...form };
        start("probe", current, lastForm);
      },
      /** 失败横幅上的重试：从当前（可能已恢复的）步骤重新取数。 */
      retry() {
        start("retry", current, lastForm);
      },
      get current() {
        return current;
      },
      get lastForm() {
        return { ...lastForm };
      },
      get busy() {
        return inFlight > 0;
      },
    };
  }

  global.VxlabCoord = { createCoordinator };
})(typeof window !== "undefined" ? window : globalThis);
