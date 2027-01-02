import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { validateUpstreamUrl, verifyUpstreamDns } from './config.mjs';

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function getOwnObject(value, key) {
  return isObject(value) && Object.hasOwn(value, key) && isObject(value[key]) ? value[key] : null;
}

export class HookRunner {
  constructor({
    webhookConfigPath = null,
    webhookUrl = '',
    webhookSecretPath = '',
    webhookSecret = '',
    webhookFormat = '',
    onReviewCmd = '',
    transcribeCmd = '',
    plugins = [],
  } = {}) {
    this.webhookConfigPath = webhookConfigPath ? path.resolve(webhookConfigPath) : null;
    this.webhookUrl = webhookUrl || process.env.REVIEW_WEBHOOK_URL || '';
    this.webhookSecretPath = webhookSecretPath || process.env.REVIEW_WEBHOOK_SECRET_FILE || '';
    this.webhookSecret = webhookSecret || process.env.REVIEW_WEBHOOK_SECRET || '';
    this.webhookFormat = webhookFormat || process.env.REVIEW_WEBHOOK_FORMAT || 'generic';
    this.onReviewCmd = onReviewCmd || process.env.REVIEW_ON_REVIEW_CMD || '';
    this.transcribeCmd = transcribeCmd || process.env.REVIEW_TRANSCRIBE_CMD || '';
    this.plugins = Array.isArray(plugins) ? [...plugins] : [];
  }

  async loadPluginFile(pluginPath) {
    const abs = path.resolve(pluginPath);
    if (!fs.existsSync(abs)) {
      throw new Error(`Plugin not found: ${abs}`);
    }
    const mod = await import(pathToFileURL(abs).href);
    const plugin = mod.default || mod;
    if (!plugin || typeof plugin !== 'object') {
      throw new Error(`Plugin must export an object: ${abs}`);
    }
    this.plugins.push({ name: plugin.name || path.basename(abs), ...plugin });
    return plugin;
  }

  async runBeforeProxyResponse(ctx) {
    let current = ctx;
    for (const p of this.plugins) {
      if (typeof p.onBeforeProxyResponse !== 'function') continue;
      try {
        const res = await p.onBeforeProxyResponse(current);
        if (res && typeof res === 'object') current = { ...current, ...res };
      } catch (err) {
        console.error(`[review-studio] plugin "${p.name}" onBeforeProxyResponse error: ${err?.message || err}`);
      }
    }
    return current;
  }

  async runTranscribe(record) {
    if (!record.audioPath || !fs.existsSync(record.audioPath)) return null;

    for (const p of this.plugins) {
      if (typeof p.transcribeAudio !== 'function') continue;
      try {
        const res = await p.transcribeAudio({
          reviewId: record.id,
          slug: record.meta.previewSlug,
          audioPath: record.audioPath,
          dir: record.dir,
        });
        if (res && (typeof res.text === 'string' || Array.isArray(res.segments))) {
          return res;
        }
      } catch (err) {
        console.error(`[review-studio] plugin "${p.name}" transcribeAudio error: ${err?.message || err}`);
      }
    }

    if (!this.transcribeCmd) return null;

    return new Promise((resolve) => {
      const child = spawn('sh', ['-c', this.transcribeCmd], {
        env: {
          ...process.env,
          REVIEW_ID: record.id,
          REVIEW_SLUG: record.meta.previewSlug,
          REVIEW_DIR: record.dir,
          REVIEW_AUDIO_PATH: record.audioPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch (_) {}
        resolve(null);
      }, 60_000);

      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          console.error(`[review-studio] transcribe command exited ${code}: ${stderr.slice(0, 200)}`);
          resolve(null);
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(trimmed));
        } catch {
          resolve({ text: trimmed, segments: [] });
        }
      });
    });
  }

  _resolveWebhookConfig(target = null, payload = null) {
    let url = target?.webhook?.url || this.webhookUrl || '';
    let secretPath = target?.webhook?.secretPath || this.webhookSecretPath || '';
    let secret = target?.webhook?.secret || this.webhookSecret || '';
    let format = target?.webhook?.format || this.webhookFormat || 'generic';
    let eventType = target?.webhook?.eventType || '';
    let fileConfig = null;

    if (this.webhookConfigPath && fs.existsSync(this.webhookConfigPath)) {
      try {
        fileConfig = JSON.parse(fs.readFileSync(this.webhookConfigPath, 'utf8'));
        if (!isObject(fileConfig)) fileConfig = null;
      } catch (err) {
        console.error(`[review-studio] failed to parse webhook config (${this.webhookConfigPath}): ${err?.message || err}`);
      }
    }

    if (!url && fileConfig) {
      if (fileConfig.url) url = fileConfig.url;
      if (fileConfig.secretPath) secretPath = fileConfig.secretPath;
      if (fileConfig.secret) secret = fileConfig.secret;
      if (fileConfig.format) format = fileConfig.format;
      if (fileConfig.eventType) eventType = fileConfig.eventType;
    }

    const targetWebhook = isObject(target?.webhook) ? target.webhook : null;
    const slug = String(payload?.slug || payload?.previewSlug || target?.slug || '').trim();
    const channelId = String(payload?.channelId || target?.channelId || target?.meta?.channelId || '').trim();
    const slugRoute = !targetWebhook && slug ? getOwnObject(fileConfig?.bySlug, slug) : null;
    const channelRoute = !targetWebhook && channelId ? getOwnObject(fileConfig?.byChannelId, channelId) : null;
    const route = slugRoute || channelRoute;

    if (route) {
      const defaultUrl = url;
      const routeUrl = route.url || defaultUrl;
      const matchesFileDefaultUrl = Boolean(fileConfig.url) && fileConfig.url === routeUrl;
      const hasFileSecretConfig = Object.hasOwn(fileConfig, 'secret') || Object.hasOwn(fileConfig, 'secretPath');
      const routeHasSecret = Object.hasOwn(route, 'secret') || Object.hasOwn(route, 'secretPath');
      url = routeUrl;
      format = route.format || fileConfig.format || format;
      eventType = route.eventType || fileConfig.eventType || eventType;
      if (routeHasSecret) {
        secretPath = route.secretPath || '';
        secret = route.secret || '';
      } else if (matchesFileDefaultUrl && (hasFileSecretConfig || url !== defaultUrl)) {
        secretPath = fileConfig.secretPath || '';
        secret = fileConfig.secret || '';
      } else if (url !== defaultUrl) {
        secretPath = '';
        secret = '';
      }
    }

    if (!secret && secretPath && fs.existsSync(secretPath)) {
      secret = fs.readFileSync(secretPath, 'utf8').trim();
    }

    return { url, secret, format: format === 'openbot' ? 'openbot' : 'generic', eventType };
  }

  async deliverWebhook(payload, target = null) {
    const cfg = this._resolveWebhookConfig(target, payload);
    if (!cfg.url) return { sent: false, reason: 'not_configured' };

    let parsedUrl;
    try {
      parsedUrl = validateUpstreamUrl(cfg.url, { allowRemote: true });
      await verifyUpstreamDns(parsedUrl);
    } catch (err) {
      const error = err?.message || 'blocked_webhook_url';
      console.error(`[review-studio] blocked webhook URL: ${error}`);
      return { sent: false, reason: 'blocked_url', error };
    }

    const rawId = String(payload?.reviewId || crypto.randomUUID()).replace(/[^A-Za-z0-9._:-]/g, '-');
    const deliveryId = `review-${rawId}`.slice(0, 256);

    const envelope =
      cfg.format === 'openbot'
        ? {
            type: cfg.eventType || 'review_submitted',
            occurredAt: new Date().toISOString(),
            data: payload,
          }
        : {
            event: cfg.eventType || 'review.submitted',
            occurredAt: new Date().toISOString(),
            review: payload,
          };

    const bodyBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
    let lastResult = { sent: false, error: 'unknown' };

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const ts = String(Math.floor(Date.now() / 1000));
        const headers = { 'Content-Type': 'application/json' };

        if (cfg.format === 'openbot') {
          if (!cfg.secret) return { sent: false, reason: 'missing_secret' };
          const sig = crypto
            .createHmac('sha256', cfg.secret)
            .update(`${ts}.${deliveryId}.`, 'utf8')
            .update(bodyBuf)
            .digest('hex');
          headers['x-openbot-timestamp'] = ts;
          headers['x-openbot-delivery-id'] = deliveryId;
          headers['x-openbot-signature'] = `sha256=${sig}`;
        } else if (cfg.secret) {
          const sig = crypto
            .createHmac('sha256', cfg.secret)
            .update(`${ts}.${deliveryId}.`, 'utf8')
            .update(bodyBuf)
            .digest('hex');
          headers['x-review-studio-timestamp'] = ts;
          headers['x-review-studio-delivery-id'] = deliveryId;
          headers['x-review-studio-signature'] = `sha256=${sig}`;
        }

        const res = await fetch(parsedUrl.toString(), {
          method: 'POST',
          headers,
          body: bodyBuf,
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        });
        if (res.ok) {
          console.log(`[review-studio] webhook delivered (${deliveryId}, format=${cfg.format}, status=${res.status}, attempt=${attempt})`);
          return { sent: true, status: res.status, attempt, format: cfg.format };
        }
        if (res.status >= 300 && res.status < 400) {
          lastResult = {
            sent: false,
            status: res.status,
            attempt,
            reason: 'redirect_blocked',
            error: `Webhook redirect (HTTP ${res.status}) blocked`,
          };
          console.error(`[review-studio] webhook redirect blocked (HTTP ${res.status}, attempt=${attempt})`);
          break;
        }
        const errText = await res.text().catch(() => '');
        lastResult = { sent: false, status: res.status, attempt, error: errText.slice(0, 200) };
        console.error(`[review-studio] webhook HTTP ${res.status} (attempt=${attempt}): ${errText.slice(0, 200)}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
      } catch (err) {
        lastResult = { sent: false, attempt, error: err?.message || 'webhook_failed' };
        console.error(`[review-studio] webhook error (attempt=${attempt}): ${lastResult.error}`);
      }
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1500));
      }
    }
    return lastResult;
  }

  runOnReviewCommand(record, target = null) {
    const cmd = target?.onReviewCmd || this.onReviewCmd;
    if (!cmd) return { ran: false };
    try {
      const child = spawn('sh', ['-c', cmd], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          REVIEW_ID: record.id,
          REVIEW_DIR_NAME: record.dirName,
          REVIEW_SLUG: record.meta.previewSlug,
          REVIEW_DIR: record.dir,
          REVIEW_SUMMARY_PATH: record.summaryPath,
          REVIEW_AUDIO_PATH: record.audioPath || '',
          REVIEW_EVENT_COUNT: String(record.meta.eventCount || 0),
          REVIEW_DRAWING_COUNT: String(record.meta.drawings?.length || 0),
        },
      });
      child.unref();
      return { ran: true };
    } catch (err) {
      console.error(`[review-studio] onReviewCmd error: ${err?.message || err}`);
      return { ran: false, error: err?.message || 'spawn_failed' };
    }
  }

  async notifyReviewSaved(record, target = null) {
    const payload = {
      reviewId: record.id,
      dirName: record.dirName,
      slug: record.meta.previewSlug,
      channelId: record.meta.channelId,
      meta: record.meta.meta || null,
      dir: record.dir,
      summaryPath: record.summaryPath,
      audioPath: record.audioPath,
      durationSec: record.meta.durationSec,
      eventCount: record.meta.eventCount,
      drawingCount: record.meta.drawings?.length || 0,
      noteCount: record.meta.noteCount || 0,
    };

    const webhook = await this.deliverWebhook(payload, target);
    const command = this.runOnReviewCommand(record, target);

    for (const p of this.plugins) {
      if (typeof p.onReviewSaved !== 'function') continue;
      try {
        await p.onReviewSaved(record, target);
      } catch (err) {
        console.error(`[review-studio] plugin "${p.name}" onReviewSaved error: ${err?.message || err}`);
      }
    }

    return { webhook, command };
  }
}
