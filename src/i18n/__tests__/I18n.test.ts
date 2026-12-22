import { I18n } from "../I18n";
import { DEFAULT_SETTINGS } from "../../settings";

const codeFor = (systemLanguage?: string) => {
  I18n.init({ ...DEFAULT_SETTINGS, i18n: { language: "auto" } }, systemLanguage);
  return I18n.code;
};

describe("I18n with the language on auto", () => {
  afterAll(() => I18n.init(DEFAULT_SETTINGS, "en"));

  it.each(["zh-TW", "zh-tw", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-TW", "zh-Hant-HK"])(
    "reads %s as Traditional Chinese",
    (tag) => expect(codeFor(tag)).toBe("zh-TW")
  );

  it.each(["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-CN", "zh-Hans-HK"])(
    "reads %s as Simplified Chinese",
    (tag) => expect(codeFor(tag)).toBe("zh")
  );

  it.each([
    ["pt-BR", "pt"],
    ["de-AT", "de"],
    ["ar-EG", "ar"],
    ["nl", "en"],
    [undefined, "en"],
  ])("reads %s as %s", (tag, code) => expect(codeFor(tag)).toBe(code));

  it("keeps a language chosen by hand", () => {
    I18n.init({ ...DEFAULT_SETTINGS, i18n: { language: "zh" } }, "zh-TW");
    expect(I18n.code).toBe("zh");
  });
});
