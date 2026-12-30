import { z } from "zod";

// The built-in controllers registered by chart.js/auto.
const chartTypeSchema = z.enum([
  "bar",
  "line",
  "pie",
  "doughnut",
  "scatter",
  "bubble",
  "radar",
  "polarArea",
]);

const chartDatasetSchema = z.looseObject({
  label: z.string().optional(),
  // Chart.js accepts arrays of points/numbers or plain-object label/value maps.
  data: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]),
  // One color or per-element colors; null or "" leaves the dataset on Chart.js defaults.
  color: z.union([z.string(), z.array(z.string())]).nullish(),
});

const chartSpecSchema = z.object({
  type: chartTypeSchema,
  title: z.string().optional(),
  labels: z.array(z.string()),
  datasets: z.array(chartDatasetSchema),
});
export type ChartSpec = z.infer<typeof chartSpecSchema>;

const structuredContentSchema = z.object({
  svg: z.string().optional(),
  chart: z.unknown().optional(),
});

type Visualization = { type: "svg"; svg: string } | { type: "chart"; chart: ChartSpec };

export function extractContent(data: Record<string, unknown>): Visualization | undefined {
  const parsed = structuredContentSchema.safeParse(data["structuredContent"]);
  if (!parsed.success) {
    return undefined;
  }
  const { svg, chart } = parsed.data;
  if (svg !== undefined && svg.length > 0) {
    return { type: "svg", svg };
  }
  const parsedChart = chartSpecSchema.safeParse(chart);
  return parsedChart.success ? { type: "chart", chart: parsedChart.data } : undefined;
}

function parseCommaLabels(raw: string): string[] {
  const labels = raw.split(",").map((label) => label.trim());
  while (labels.length > 0 && labels.at(-1) === "") {
    labels.pop();
  }
  return labels;
}

export function parseChartSpecInput(args: Record<string, unknown>): ChartSpec {
  const labels =
    typeof args["labels"] === "string" ? parseCommaLabels(args["labels"]) : args["labels"];
  let datasets = args["datasets"];
  if (typeof datasets === "string") {
    try {
      datasets = datasets.length === 0 ? [] : JSON.parse(datasets);
    } catch {
      throw new Error("datasets must be a valid JSON array");
    }
  }
  return chartSpecSchema.parse({ ...args, labels, datasets });
}

export function parseChartInput(args: Record<string, unknown>): ChartSpec | undefined {
  if (
    typeof args["type"] !== "string" ||
    args["type"].length === 0 ||
    args["labels"] === undefined ||
    args["datasets"] === undefined ||
    args["labels"] === "" ||
    args["datasets"] === ""
  ) {
    return undefined;
  }
  return parseChartSpecInput(args);
}
