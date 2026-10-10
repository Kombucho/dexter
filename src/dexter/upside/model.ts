/**
 * A small L2 logistic regression. Fit on the training slice only.
 * Columns are standardized with the training mean and variance.
 * A constant column is not a feature the caller has to pass.
 */

export interface LogisticModel {
  w: number[];
  mean: number[];
  std: number[];
}

function sigmoid(z: number): number {
  if (z > 30) return 1;
  if (z < -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

/** Train-median fill so a missing coordinate does not drop the row. The mask of what was missing is not a feature. */
export function medianImpute(rows: (number | null)[][]): { x: number[][]; medians: number[] } {
  const width = rows[0]?.length ?? 0;
  const medians: number[] = [];
  for (let j = 0; j < width; j++) {
    const col = rows.map((r) => r[j]).filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
    medians.push(col.length ? col[Math.floor(col.length / 2)] : 0);
  }
  const x = rows.map((r) => r.map((v, j) => (v !== null && Number.isFinite(v) ? v : medians[j])));
  return { x, medians };
}

export function applyMedians(row: (number | null)[], medians: number[]): number[] {
  return row.map((v, j) => (v !== null && Number.isFinite(v) ? v : medians[j] ?? 0));
}

export function fitLogistic(x: number[][], y: (0 | 1)[], opts: { steps?: number; lr?: number; l2?: number } = {}): LogisticModel {
  const steps = opts.steps ?? 400;
  const lr = opts.lr ?? 0.15;
  const l2 = opts.l2 ?? 1;
  const n = x.length;
  const d = x[0]?.length ?? 0;
  const mean = Array.from({ length: d }, () => 0);
  const std = Array.from({ length: d }, () => 1);
  for (let j = 0; j < d; j++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += x[i][j];
    mean[j] = n ? s / n : 0;
    let v = 0;
    for (let i = 0; i < n; i++) v += (x[i][j] - mean[j]) ** 2;
    const sd = n > 1 ? Math.sqrt(v / (n - 1)) : 1;
    std[j] = sd > 1e-12 ? sd : 1;
  }
  const w = Array.from({ length: d + 1 }, () => 0);
  if (!n || !d) return { w, mean, std };
  for (let step = 0; step < steps; step++) {
    const g = Array.from({ length: d + 1 }, () => 0);
    for (let i = 0; i < n; i++) {
      let z = w[0];
      for (let j = 0; j < d; j++) z += w[j + 1] * ((x[i][j] - mean[j]) / std[j]);
      const err = sigmoid(z) - y[i];
      g[0] += err;
      for (let j = 0; j < d; j++) g[j + 1] += err * ((x[i][j] - mean[j]) / std[j]);
    }
    w[0] -= (lr * g[0]) / n;
    for (let j = 0; j < d; j++) w[j + 1] -= lr * (g[j + 1] / n + (l2 * w[j + 1]) / n);
  }
  return { w, mean, std };
}

export function predictLogistic(model: LogisticModel, row: number[]): number {
  let z = model.w[0] ?? 0;
  for (let j = 0; j < model.mean.length; j++) z += (model.w[j + 1] ?? 0) * ((row[j] - model.mean[j]) / model.std[j]);
  return sigmoid(z);
}
