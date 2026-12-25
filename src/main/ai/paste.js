'use strict';

const { randomUUID } = require('node:crypto');
const { nativeImage } = require('electron');
const { getProviderSpec } = require('./providers');
const { probe } = require('./composer');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Serialize the two phases of a screenshot with other clipboard operations.
// A queued operation inherits the paper/provider epoch from the user's click.
class PasteService {
  constructor(manager) {
    this.manager = manager;
    this.tail = Promise.resolve();
  }

  send(kind, payload, options = {}) {
    const manager = this.manager;
    const provider = options.expectedProvider || manager.activeProvider;
    const context = {
      expectedPaperId: options.expectedPaperId || manager.currentPaperId,
      expectedProvider: provider,
      expectedEpoch: manager.paperContextEpoch,
    };
    const run = this.tail.then(() => this.deliver(kind, payload, context));
    this.tail = run.catch(() => {});
    return run;
  }

  async deliver(kind, payload, context) {
    const manager = this.manager;
    const provider = context.expectedProvider;
    const selectors = getProviderSpec(provider, manager.providers)?.selectors;
    if (!Array.isArray(selectors) || !selectors.length) throw new Error('未配置服务商消息输入框');
    const clipboard = manager.clipboardAdapter;
    manager._assertTargetContextMatches(context);
    await manager._waitForViewReady(provider);
    manager._assertTargetContextMatches(context);
    const view = manager.views.get(provider);
    if (!view || view.webContents.isDestroyed()) throw new Error('右侧 AI 视图已关闭');
    const wc = view.webContents;
    const initialUrl = wc.getURL();
    const token = randomUUID();
    const checkPage = () => manager._assertSamePasteTargetAsInitial(provider, view, initialUrl, context);
    const checkFocus = async (action = 'check') => {
      checkPage();
      if (!(await probe(wc, action, token, selectors))) {
        throw new Error('消息输入框焦点已变化，已停止粘贴，请重新确认输入框');
      }
      checkPage();
    };

    manager._assertLivePageMatchesPaperBinding(provider, view);
    checkPage();
    try {
      wc.focus();
      const before = await probe(wc, 'focus', token, selectors);
      if (!before) throw new Error('未在右侧 AI 页面找到可用的对话输入框（请确认已登录并进入对话界面）');
      await wait(35);
      await checkFocus();
      let method;
      if (kind === 'file') {
        const result = await clipboard.writeFileDrop(payload.file);
        method = result?.method;
      } else if (kind === 'image') {
        const image = nativeImage.createFromDataURL(payload.dataUrl);
        if (image.isEmpty()) throw new Error('截图为空，无法粘贴');
        clipboard.writeImage(image, payload.dataUrl);
      } else {
        clipboard.writeText(String(payload.text || ''));
      }
      // FileDropList preparation may cross many browser events. Never refocus
      // an arbitrary active field here, even if URL and paper still match.
      await checkFocus();
      await clipboard.pasteToWebContents(wc);
      await wait(95);
      const after = await probe(wc, 'inspect', token, selectors).catch(() => null);
      const confirmed = Boolean(
        after &&
          (kind === 'text'
            ? after.textLength > before.textLength
            : after.attachmentCount > before.attachmentCount)
      );
      const result = {
        ok: true,
        provider,
        method,
        confirmed,
        status: confirmed ? 'confirmed' : 'paste_attempted',
      };

      if (kind === 'image' && payload.caption) {
        await wait(manager.captionDelayMs);
        try {
          await checkFocus('caption');
          clipboard.writeText(payload.caption);
          await checkFocus();
          await clipboard.pasteToWebContents(wc);
        } catch (err) {
          return {
            ...result,
            status: 'partial_image_only',
            partial: true,
            captionSkipped: true,
            captionError: err.message,
          };
        }
      }
      return result;
    } finally {
      if (!wc.isDestroyed()) await probe(wc, 'release', token, selectors).catch(() => {});
    }
  }
}

module.exports = { PasteService };
