/**
 * Rumo ao CFO - Telemetry & RUM (Real User Metrics) Service
 * Coleta e agrega Core Web Vitals com anonimização estrita conforme a LGPD.
 * Zero armazenamento de IP, geolocalização exata, cookies ou dados pessoais.
 */

export interface WebVitalPayload {
  name: 'FCP' | 'LCP' | 'CLS' | 'INP' | 'TTFB';
  value: number;
  rating: 'good' | 'needs-improvement' | 'poor';
  delta?: number;
  id?: string;
  url: string;
}

interface AggregatedMetric {
  count: number;
  sum: number;
  min: number;
  max: number;
  goodCount: number;
  needsImprovementCount: number;
  poorCount: number;
}

class TelemetryService {
  private metricsMap = new Map<string, AggregatedMetric>();
  private readonly maxTrackedUrls = 50;

  public recordVital(data: WebVitalPayload): boolean {
    if (!data || typeof data.name !== 'string' || typeof data.value !== 'number') {
      return false;
    }

    const validNames = ['FCP', 'LCP', 'CLS', 'INP', 'TTFB'];
    if (!validNames.includes(data.name)) return false;

    const maxBound = data.name === 'CLS' ? 1000 : 600_000;
    if (!Number.isFinite(data.value) || data.value < 0 || data.value > maxBound) {
      return false;
    }

    if (data.rating !== 'good' && data.rating !== 'needs-improvement' && data.rating !== 'poor') {
      return false;
    }

    // Sanitização estrita de rota para evitar TypeError, vazamento de PII ou poluição de chaves
    const rawUrl = typeof data.url === 'string' ? data.url : '/';
    let pathOnly = rawUrl.replace(/[\x00-\x1f\x7f]+/g, '').trim();
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathOnly)) {
      try {
        pathOnly = new URL(pathOnly).pathname;
      } catch {
        pathOnly = '/';
      }
    }
    const cleanUrl = (
      pathOnly
        .split(/[?#]/)[0]
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ':email')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ':id')
        .replace(/\/\d{4,}/g, '/:id') || '/'
    ).slice(0, 100);
    const key = `${data.name}:${cleanUrl}`;

    if (!this.metricsMap.has(key)) {
      if (this.metricsMap.size >= this.maxTrackedUrls) {
        return false;
      }
      this.metricsMap.set(key, {
        count: 0,
        sum: 0,
        min: data.value,
        max: data.value,
        goodCount: 0,
        needsImprovementCount: 0,
        poorCount: 0,
      });
    }

    const stat = this.metricsMap.get(key)!;
    stat.count++;
    stat.sum += data.value;
    stat.min = Math.min(stat.min, data.value);
    stat.max = Math.max(stat.max, data.value);

    if (data.rating === 'good') stat.goodCount++;
    else if (data.rating === 'needs-improvement') stat.needsImprovementCount++;
    else if (data.rating === 'poor') stat.poorCount++;

    return true;
  }

  public getSummary(): Record<string, any> {
    const summary: Record<string, any> = {};
    for (const [key, stat] of this.metricsMap.entries()) {
      summary[key] = {
        samples: stat.count,
        avg: stat.count > 0 ? Number((stat.sum / stat.count).toFixed(2)) : 0,
        min: stat.min,
        max: stat.max,
        p75Distribution: {
          goodPercent: stat.count > 0 ? Math.round((stat.goodCount / stat.count) * 100) : 0,
          poorPercent: stat.count > 0 ? Math.round((stat.poorCount / stat.count) * 100) : 0,
        },
      };
    }
    return summary;
  }
}

export const telemetryService = new TelemetryService();
