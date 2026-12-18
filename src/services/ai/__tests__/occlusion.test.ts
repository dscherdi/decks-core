import type { HttpClient, HttpRequest, HttpResponse } from "../HttpClient";
import {
  AiOcclusionService,
  buildOcclusionPrompt,
  finishFoundMasks,
  parseOcclusionReply,
  parseOcclusionTerms,
} from "../occlusion";
import { DECKS_OCCLUSION } from "../models";
import type { AiProviderConfig } from "../types";

class MockHttp implements HttpClient {
  public requests: HttpRequest[] = [];
  constructor(private readonly reply: string) {}
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req);
    return { status: 200, text: this.reply };
  }
}

const chat = (content: string): string => JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] });
const size = { width: 1600, height: 1000 };
const image = { mimeType: "image/jpeg", dataBase64: "AAAA" };

describe("parseOcclusionReply", () => {
  it("reads the backend's percent boxes and title", () => {
    const r = parseOcclusionReply('{"title":"Heart","masks":[{"x":10,"y":20,"w":5,"h":2,"answer":"Aorta"}]}', "xy", size);
    expect(r).toEqual({ title: "Heart", masks: [{ x: 10, y: 20, w: 5, h: 2, answer: "Aorta" }] });
  });

  it("swaps box_2d's [ymin, xmin, ymax, xmax] into x, y", () => {
    const r = parseOcclusionReply('{"masks":[{"box_2d":[100,200,150,400],"answer":"Aorta"}]}', "yx", size);
    expect(r.masks).toEqual([{ x: 20, y: 10, w: 20, h: 5, answer: "Aorta" }]);
  });

  it("reads a bare array of bbox_2d boxes inside a code fence", () => {
    const r = parseOcclusionReply('```json\n[{"bbox_2d":[200,100,400,150],"answer":"Aorta"}]\n```', "xy", size);
    expect(r.masks).toEqual([{ x: 20, y: 10, w: 20, h: 5, answer: "Aorta" }]);
  });

  it("scales pixel boxes by the image size", () => {
    const r = parseOcclusionReply('{"masks":[{"bbox_2d":[320,100,1600,200],"answer":"A"}]}', "xy", size);
    expect(r.masks[0]).toEqual({ x: 20, y: 10, w: 80, h: 10, answer: "A" });
  });

  it("recovers near-JSON boxes", () => {
    const r = parseOcclusionReply('{"masks": [{"bbox_2d":[50 175 150 225],"answer":"Capillaire"}, {"bbox_820,215,905,245],"answer":"Peroxisome"}]', "xy", size);
    expect(r.masks.map((m) => m.answer)).toEqual(["Capillaire", "Peroxisome"]);
    expect(r.masks[0]).toMatchObject({ x: 5, y: 17.5, w: 10, h: 5 });
  });

  it("returns nothing for prose", () => {
    expect(parseOcclusionReply("I need to identify the labels first.", "xy", size)).toEqual({ title: "", masks: [] });
  });
});

describe("finishFoundMasks", () => {
  let n = 0;
  const newId = () => `m${++n}`;

  it("pads by 15% of the height, at least a quarter percent of the long edge", () => {
    const [m] = finishFoundMasks([{ x: 10, y: 10, w: 10, h: 4, answer: "Aorta" }], { ...size, newId });
    // 4% of 1000 px = 40 px tall; pad 6 px = 0.375% across, 0.6% down.
    expect(m).toMatchObject({ x: 9.6, y: 9.4, w: 10.8, h: 5.2, answer: "Aorta" });
    const [tiny] = finishFoundMasks([{ x: 50, y: 50, w: 2, h: 0.5, answer: "hub" }], { ...size, newId });
    // 5 px tall: the 4 px floor (0.25% of 1600) wins.
    expect(tiny).toMatchObject({ x: 49.8, y: 49.6, w: 2.5, h: 1.3 });
  });

  it("clamps to the image and drops specks and duplicates", () => {
    const out = finishFoundMasks(
      [
        { x: -2, y: 98, w: 10, h: 5, answer: "Edge" },
        { x: 40, y: 40, w: 0.1, h: 3, answer: "Speck" },
        { x: 20, y: 20, w: 10, h: 4, answer: "First" },
        { x: 21, y: 20.5, w: 9, h: 3.5, answer: "Again" },
      ],
      { ...size, newId },
    );
    expect(out.map((m) => m.answer)).toEqual(["Edge", "First"]);
    expect(out[0].x).toBe(0);
    expect(out[0].y + out[0].h).toBeLessThanOrEqual(100);
  });

  it("keeps the user's masks when asked", () => {
    const existing = [{ id: "mine", x: 20, y: 20, w: 10, h: 4, answer: "" }];
    const found = [
      { x: 20, y: 20, w: 10, h: 4, answer: "Under mine" },
      { x: 60, y: 60, w: 10, h: 4, answer: "Free" },
    ];
    expect(finishFoundMasks(found, { ...size, newId, existing, keepExisting: true }).map((m) => m.answer)).toEqual(["Free"]);
    expect(finishFoundMasks(found, { ...size, newId, existing, keepExisting: false })).toHaveLength(2);
  });
});

describe("parseOcclusionTerms", () => {
  it("splits on commas and lines, trims and drops repeats", () => {
    expect(parseOcclusionTerms("Nucleus, mitochondrion\n nucleus ;; Golgi apparatus ")).toEqual(["Nucleus", "mitochondrion", "Golgi apparatus"]);
  });
});

describe("buildOcclusionPrompt", () => {
  it("asks for the provider's box order and lists the terms", () => {
    const yx = buildOcclusionPrompt("labels", ["Aorta"], "yx");
    expect(yx.user).toContain('"box_2d":[ymin,xmin,ymax,xmax]');
    expect(yx.user).toContain("Only these, one mask each: Aorta");
    const xy = buildOcclusionPrompt("parts", [], "xy");
    expect(xy.user).toContain('"bbox_2d":[x_min,y_min,x_max,y_max]');
    expect(xy.user).not.toContain("Only these");
    expect(xy.system).toContain("JSON");
  });
});

describe("AiOcclusionService", () => {
  it("sends the hosted provider the image and options only", async () => {
    const http = new MockHttp(chat('{"title":"Heart","masks":[{"x":1,"y":2,"w":3,"h":4,"answer":"Aorta"}]}'));
    const config: AiProviderConfig = { provider: "decks-pro", model: "decks-tier-fast", apiKey: "dk_test" };
    const r = await new AiOcclusionService(http).find(config, { image, ...size, mode: "parts", terms: ["Aorta"] });
    const body = JSON.parse(http.requests[0].body ?? "{}");
    expect(http.requests[0].url).toMatch(/\/api\/generate$/);
    expect(body).toEqual({
      model: DECKS_OCCLUSION,
      images: [image],
      occlusion: { mode: "parts", terms: ["Aorta"], width: 1600, height: 1000 },
    });
    expect(r).toEqual({ title: "Heart", masks: [{ x: 1, y: 2, w: 3, h: 4, answer: "Aorta" }] });
  });

  it("builds the prompt itself for an own-key provider", async () => {
    const http = new MockHttp(chat('{"masks":[{"bbox_2d":[200,100,400,150],"answer":"Aorta"}]}'));
    const config: AiProviderConfig = { provider: "openai", model: "gpt-5.4-mini", apiKey: "sk-test" };
    const r = await new AiOcclusionService(http).find(config, { image, ...size, mode: "labels" });
    const body = JSON.parse(http.requests[0].body ?? "{}");
    expect(body.model).toBe("gpt-5.4-mini");
    expect(JSON.stringify(body.messages)).toContain("bbox_2d");
    expect(JSON.stringify(body.messages)).toContain("data:image/jpeg;base64,AAAA");
    expect(r.masks).toEqual([{ x: 20, y: 10, w: 20, h: 5, answer: "Aorta" }]);
  });
});
