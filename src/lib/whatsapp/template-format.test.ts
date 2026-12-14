import { describe, expect, it } from "vitest";
import { templateSegments } from "./template-format";

const plain = { bold: false, italic: false, strike: false };

describe("templateSegments", () => {
  it("splits text and variables", () => {
    expect(templateSegments("Hi {{1}}, welcome")).toEqual([
      { kind: "text", text: "Hi ", ...plain },
      { kind: "var", key: "1", ...plain },
      { kind: "text", text: ", welcome", ...plain },
    ]);
  });

  it("applies WhatsApp formatting and hides the markers", () => {
    expect(templateSegments("a *bold* _it_ ~gone~")).toEqual([
      { kind: "text", text: "a ", ...plain },
      { kind: "text", text: "bold", ...plain, bold: true },
      { kind: "text", text: " ", ...plain },
      { kind: "text", text: "it", ...plain, italic: true },
      { kind: "text", text: " ", ...plain },
      { kind: "text", text: "gone", ...plain, strike: true },
    ]);
  });

  it("gives a wrapped variable the style around it", () => {
    expect(templateSegments("*{{1}}* is your code")).toEqual([
      { kind: "var", key: "1", ...plain, bold: true },
      { kind: "text", text: " is your code", ...plain },
    ]);
  });

  it("does not read underscores in named variables as italics", () => {
    expect(templateSegments("Hi {{first_name}} and {{last_name}}")).toEqual([
      { kind: "text", text: "Hi ", ...plain },
      { kind: "var", key: "first_name", ...plain },
      { kind: "text", text: " and ", ...plain },
      { kind: "var", key: "last_name", ...plain },
    ]);
  });

  it("leaves lone markers and mid-word markers as text", () => {
    expect(templateSegments("5 * 3 = 2*7, snake_case_name")).toEqual([
      { kind: "text", text: "5 * 3 = 2*7, snake_case_name", ...plain },
    ]);
  });
});
