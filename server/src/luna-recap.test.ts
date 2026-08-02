import { describe, expect, test } from "bun:test";
import {
  buildLunaRecapAgentRequest,
  limitEpubToProgress,
  parseLunaRecap,
  parseOpdsCatalog,
  selectOpdsEpubEntry,
  type EpubSection,
} from "./luna-recap";

describe("Luna EPUB recap", () => {
  test("parses BookOrbit EPUB acquisition entries and rejects foreign URLs", () => {
    const entries = parseOpdsCatalog(
      `
        <feed>
          <entry>
            <title>The Hot Zone</title>
            <id>urn:bookorbit:book:494</id>
            <author><name>Richard Preston</name></author>
            <link rel="http://opds-spec.org/acquisition" href="/api/v1/opds/494/download?fileId=436" type="application/epub+zip" title="EPUB"/>
            <link rel="http://opds-spec.org/acquisition" href="https://attacker.example/book.epub" type="application/epub+zip"/>
          </entry>
        </feed>
      `,
      new URL("https://books.example/api/v1/opds/catalog?q=The+Hot+Zone"),
    );

    expect(entries).toEqual([
      {
        bookId: 494,
        title: "The Hot Zone",
        authors: ["Richard Preston"],
        downloadUrl:
          "https://books.example/api/v1/opds/494/download?fileId=436",
      },
    ]);
    expect(
      selectOpdsEpubEntry(entries, "The Hot Zone", ["Richard Preston"]),
    ).toEqual(entries[0]);
    expect(
      selectOpdsEpubEntry(
        [
          {
            ...entries[0]!,
            title: "The Hot Zone: A Terrifying True Story",
          },
        ],
        "The Hot Zone",
        [],
      )?.title,
    ).toBe("The Hot Zone: A Terrifying True Story");
  });

  test("exposes no EPUB text after the Hardcover progress boundary", () => {
    const sections: EpubSection[] = [
      { index: 0, title: "One", text: "a".repeat(100) },
      { index: 1, title: "Two", text: "b".repeat(100) },
      { index: 2, title: "Three", text: "SECRET".repeat(20) },
    ];
    const limited = limitEpubToProgress(sections, 50);

    expect(limited.totalCharacters).toBe(320);
    expect(limited.readableCharacters).toBeLessThanOrEqual(160);
    expect(limited.sections.map((section) => section.title)).toEqual(["One", "Two"]);
    expect(limited.sections.some((section) => section.text.includes("SECRET"))).toBe(
      false,
    );
  });

  test("builds a forced first tool turn and parses a bounded recap", () => {
    const request = buildLunaRecapAgentRequest(
      "openai/gpt-5.6-luna",
      [{ role: "user", content: "recap" }],
      [],
      123,
      true,
    ) as Record<string, unknown>;

    expect(request).toMatchObject({
      model: "openai/gpt-5.6-luna",
      tool_choice: "required",
      parallel_tool_calls: false,
      max_tokens: 500,
      response_format: {
        type: "json_schema",
        json_schema: {
          schema: {
            properties: {
              summary: { maxLength: 400 },
            },
          },
        },
      },
      seed: 123,
    });
    expect(
      parseLunaRecap(
        '{"summary":"**Charles** enters the facility and learns why the outbreak alarms the team."}',
      ),
    ).toBe(
      "Charles enters the facility and learns why the outbreak alarms the team.",
    );
    const boundedRecap = parseLunaRecap(
      `${"word ".repeat(40)}A complete sentence. ${"later ".repeat(40)}`,
    );
    expect(boundedRecap.length).toBeLessThanOrEqual(400);
    expect(boundedRecap).toEndWith("…");

    const incompleteAtLimit = `${"Context ".repeat(45)}the direction changes, unfinished phrase`
      .padEnd(400, "x")
      .slice(0, 400);
    const cleanRecap = parseLunaRecap(incompleteAtLimit);
    expect(cleanRecap.length).toBeLessThanOrEqual(400);
    expect(cleanRecap).toEndWith("changes…");
  });
});
