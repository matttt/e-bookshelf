import { describe, expect, test } from "bun:test";
import {
  buildTerraDescriptionRequest,
  parseTerraDescriptionSummary,
} from "./terra-description";

describe("Terra Hardcover description summary", () => {
  test("sends the full description as untrusted data with a strict character limit", () => {
    const description = "A complete description with every important detail.";
    const request = buildTerraDescriptionRequest(
      "openai/gpt-5.6-terra",
      description,
      42,
    ) as {
      model: string;
      messages: Array<{ content: string }>;
      response_format: {
        json_schema: {
          schema: {
            properties: {
              descriptionSummary: { maxLength: number };
            };
          };
        };
      };
    };

    expect(request.model).toBe("openai/gpt-5.6-terra");
    expect(request.messages[1]?.content).toContain(description);
    expect(
      request.response_format.json_schema.schema.properties.descriptionSummary.maxLength,
    ).toBe(150);
  });

  test("parses JSON and safely bounds noncompliant provider output", () => {
    expect(
      parseTerraDescriptionSummary(
        '{"descriptionSummary":"A compact premise."}',
      ),
    ).toBe("A compact premise.");

    const bounded = parseTerraDescriptionSummary(
      JSON.stringify({
        descriptionSummary: "word ".repeat(40),
      }),
    );
    expect(bounded.length).toBeLessThanOrEqual(150);
    expect(bounded).toEndWith("…");
  });
});
