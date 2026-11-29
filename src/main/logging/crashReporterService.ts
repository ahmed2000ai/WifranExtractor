import fs from 'fs';
import path from 'path';
import * as logger from './logger';

const SENSITIVE_KEY_REGEX = /(key|secret|token|auth|password|credential|bearer)=?[^\s&"']*/gi;

export function sanitizeCrashDetails(text: string): string {
  if (!text) return '';
  return text.replace(SENSITIVE_KEY_REGEX, '[REDACTED_CREDENTIAL]');
}

export interface CrashReportEntry {
  timestamp: string;
  type: 'render-process-gone' | 'did-fail-load' | 'unresponsive' | 'uncaught-exception';
  details: Record<string, any>;
}

export class CrashReporterService {
  private logFilePath: string;

  constructor(customLogPath?: string) {
    if (customLogPath) {
      this.logFilePath = customLogPath;
    } else {
      const baseDir =
        process.env.WIFRAN_OFFLINE_UAT === '1'
          ? path.join(process.cwd(), 'workspaces_uat', 'logs')
          : path.join(process.cwd(), 'Extracts', 'logs');
      this.logFilePath = path.join(baseDir, 'renderer-diagnostics.log');
    }
  }

  public recordCrash(entry: CrashReportEntry): void {
    try {
      const dir = path.dirname(this.logFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const sanitizedDetails: Record<string, any> = {};
      for (const [k, v] of Object.entries(entry.details || {})) {
        if (typeof v === 'string') {
          sanitizedDetails[k] = sanitizeCrashDetails(v);
        } else if (typeof v === 'object' && v !== null) {
          sanitizedDetails[k] = JSON.parse(sanitizeCrashDetails(JSON.stringify(v)));
        } else {
          sanitizedDetails[k] = v;
        }
      }

      const logLine = JSON.stringify({
        timestamp: entry.timestamp,
        type: entry.type,
        details: sanitizedDetails
      }) + '\n';

      fs.appendFileSync(this.logFilePath, logLine, 'utf8');
      logger.error(`[CrashReporter] Recorded ${entry.type}:`, sanitizedDetails);
    } catch (err: any) {
      logger.error(`[CrashReporter] Failed to write crash log: ${err.message}`);
    }
  }

  public getFallbackCrashHtml(title: string, message: string, technicalDetails?: string): string {
    const cleanTitle = sanitizeCrashDetails(title);
    const cleanMessage = sanitizeCrashDetails(message);
    const cleanTech = technicalDetails ? sanitizeCrashDetails(technicalDetails) : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Wifran Extractor — Process Recovery</title>
  <style>
    body {
      background-color: #020617;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      margin: 0;
      padding: 40px 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      box-sizing: border-box;
    }
    .card {
      background-color: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 16px;
      max-width: 640px;
      width: 100%;
      padding: 32px;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
    }
    .header {
      display: flex;
      align-items: center;
      gap: 16px;
      border-bottom: 1px solid #1e293b;
      padding-bottom: 20px;
      margin-bottom: 20px;
    }
    .icon { font-size: 36px; }
    h1 { margin: 0; font-size: 20px; color: #ffffff; }
    p.subtitle { margin: 4px 0 0; font-size: 13px; color: #94a3b8; }
    .msg-box {
      background: rgba(225, 29, 72, 0.1);
      border: 1px solid rgba(225, 29, 72, 0.3);
      color: #fecdd3;
      padding: 14px;
      border-radius: 10px;
      font-size: 13px;
      line-height: 1.5;
      margin-bottom: 20px;
      word-break: break-word;
    }
    pre.tech {
      background: #020617;
      border: 1px solid #1e293b;
      padding: 12px;
      border-radius: 8px;
      font-size: 11px;
      color: #cbd5e1;
      overflow-x: auto;
      max-height: 200px;
    }
    .actions {
      display: flex;
      gap: 12px;
      margin-top: 24px;
    }
    button {
      padding: 10px 18px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      border: none;
      transition: all 0.2s;
    }
    .btn-primary {
      background: #4f46e5;
      color: #ffffff;
    }
    .btn-primary:hover { background: #4338ca; }
    .btn-secondary {
      background: #1e293b;
      color: #e2e8f0;
      border: 1px solid #334155;
    }
    .btn-secondary:hover { background: #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="icon">🛡️</div>
      <div>
        <h1>${cleanTitle}</h1>
        <p class="subtitle">Electron process recovery mechanism engaged</p>
      </div>
    </div>
    <div class="msg-box">
      ${cleanMessage}
    </div>
    ${cleanTech ? `<pre class="tech">${cleanTech}</pre>` : ''}
    <div class="actions">
      <button class="btn-primary" onclick="window.location.reload()">🔄 Reload Extractor</button>
      <button class="btn-secondary" onclick="window.history.back()">← Go Back</button>
    </div>
  </div>
</body>
</html>`;
  }
}

export const sharedCrashReporterService = new CrashReporterService();
