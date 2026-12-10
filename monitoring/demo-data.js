const minute = 60_000;

export const windows = {
  '15m': { name: 'Last 15 minutes', minutes: 15 },
  '1h': { name: 'Last hour', minutes: 60 },
  '6h': { name: 'Last 6 hours', minutes: 360 },
  '24h': { name: 'Last 24 hours', minutes: 1440 },
  '7d': { name: 'Last 7 days', minutes: 10080 },
};

export const services = [
  { name: 'api-gateway', type: 'Edge service', icon: 'layers', requests: 652, error: 0.18, latency: 142 },
  { name: 'checkout-service', type: 'Application', icon: 'box', requests: 286, error: 0.84, latency: 248 },
  { name: 'payment-worker', type: 'Background worker', icon: 'zap', requests: 124, error: 0.42, latency: 311 },
  { name: 'identity-service', type: 'Application', icon: 'shield', requests: 107, error: 0.09, latency: 104 },
  { name: 'catalog-service', type: 'Application', icon: 'grid', requests: 78, error: 0.12, latency: 131 },
  { name: 'notification-worker', type: 'Background worker', icon: 'bell', requests: 37, error: 0.17, latency: 112 },
];

const traffic = [42, 47, 43, 58, 54, 48, 62, 71, 55, 51, 63, 66, 60, 69, 63, 74, 63, 69, 82, 72, 86, 77, 70, 63, 69, 78, 74, 85, 77, 88, 80, 74, 83, 89, 81, 91, 83, 94, 86, 92];
const exampleId = '44d7459dc3234535b9172f670fd3a4ab';

export function getSnapshot(range, environment, now = Date.now()) {
  const end = Math.floor(now / minute) * minute;
  const duration = windows[range].minutes * minute;
  const start = end - duration;
  const staging = environment === 'staging';
  const windowScale = { '15m': 0.63, '1h': 0.71, '6h': 0.91, '24h': 1, '7d': 0.84 }[range];
  const scale = windowScale * (staging ? 0.28 : 1);
  const inventory = services.map((service) => ({
    ...service,
    requests: Math.round(service.requests * scale),
    error: Number((service.error * (staging ? 0.65 : 1)).toFixed(2)),
    latency: Math.round(service.latency * (staging ? 0.85 : windowScale ** 0.2)),
    status: service.name === 'checkout-service' && !staging ? 'Degraded' : 'Healthy',
  }));
  const alerts = staging ? [] : [
    { id: 'checkout-latency', title: 'Elevated checkout latency', service: 'checkout-service', severity: 'Warning', time: end - 8 * minute, detail: 'p95 latency crossed the 240 ms threshold.', traceId: exampleId },
    { id: 'worker-retries', title: 'Payment retries increased', service: 'payment-worker', severity: 'Warning', time: end - 24 * minute, detail: 'Retry volume crossed the demo baseline.' },
  ].filter(({ time }) => time >= start);
  const traces = [
    { id: exampleId, service: 'checkout-service', operation: 'POST /checkout', duration: staging ? 153 : 482, status: staging ? 'OK' : 'Error', time: end - 8 * minute },
    { id: '5f105997b71d4b23ada4b4f186423e1e', service: 'api-gateway', operation: 'GET /api/catalog', duration: 89, status: 'OK', time: end - 14 * minute },
    { id: 'f9ea354541814af9958dc2f4a595f64f', service: 'payment-worker', operation: 'process-payment', duration: 311, status: 'OK', time: end - 24 * minute },
    { id: '519d83f297ff4adb8a5480e6c017dd8d', service: 'identity-service', operation: 'POST /session', duration: 104, status: 'OK', time: end - 35 * minute },
  ].filter(({ time }) => time >= start);
  const logs = traces.map((trace) => ({
    time: trace.time, service: trace.service, traceId: trace.id,
    level: trace.status === 'Error' ? 'ERROR' : 'INFO',
    message: trace.status === 'Error' ? 'Synthetic checkout dependency timed out' : `${trace.operation} completed`,
  }));
  const requests = inventory.reduce((total, service) => total + service.requests, 0);
  const points = traffic.map((value, index) => ({
    time: start + Math.round(index * duration / (traffic.length - 1)),
    requests: Math.round(value * 13.5 * scale),
    latency: Math.round((91 + value * 1.38 + Math.sin(index * 1.9) * 27) * (staging ? 0.85 : 1)),
    errors: Number(((0.06 + (value % 19) / 45) * (staging ? 0.65 : 1)).toFixed(2)),
  }));

  return {
    source: 'synthetic', range, environment, start, end, points, services: inventory, alerts, traces, logs,
    summary: {
      requests,
      errors: requests ? Number((inventory.reduce((total, service) => total + service.requests * service.error, 0) / requests).toFixed(2)) : 0,
      latency: Math.round((staging ? 182 : 214) * windowScale ** 0.2),
      uptime: staging ? '100.00' : '99.98',
    },
  };
}
