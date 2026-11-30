
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, Output } from "ai";
import { z } from "zod";

const MODEL = "qwen/qwen3.8-27b";

// Medical report extraction schema
export const extractionSchema = z.object({
  is_medical_report: z.boolean(),
  report_date: z.string().nullable(),
  lab_name: z.string().nullable(),

  tests: z.array(
    z.object({
      test_name: z.string(),
      value_text: z.string(),
      value_num: z.number().nullable(),
      unit: z.string().nullable(),
      ref_low: z.number().nullable(),
      ref_high: z.number().nullable(),
      ref_text: z.string().nullable(),
      flag: z.enum(["low", "normal", "high", "unknown"]),
    }),
  ),

  issues: z.array(z.string()),
  summary_en: z.string(),
  summary_hi: z.string(),
});

export type Extraction = z.infer<typeof extractionSchema>;

// NLP instructions for the AI model
const INSTRUCTIONS = `
You are a medical laboratory report information extraction system.

Extract only information explicitly visible in the supplied report text.

Rules:
- Never invent or guess test values, units, dates or reference ranges.
- Use null when information is missing.
- Preserve the original printed value in value_text.
- Compare numeric values only with the printed reference range.
- Use low, normal, high or unknown for flag.
- Report missing or unreadable information in issues.
- Do not diagnose or prescribe treatment.
- Write a simple English summary (maximum 120 words).
- Write the equivalent summary in simple Hindi (Devanagari).
- If the text is not a medical report, set is_medical_report=false
  and return an empty tests array.
`;

// Helper for readable server-side error logs
function getErrorDetails(error: unknown) {
  if (error instanceof Error) {
    const details = error as Error & {
      statusCode?: number;
      status?: number;
      responseBody?: string;
    };

    return {
      name: details.name,
      message: details.message,
      statusCode: details.statusCode,
      status: details.status,
      responseBody: details.responseBody,
      cause: details.cause,
      stack: details.stack,
    };
  }

  return {
    message: String(error),
  };
}

// Extract selectable text from a PDF using PDF.js
async function extractPdfText(file: ArrayBuffer): Promise<string> {
  const { getDocument } = await import(
    /* @vite-ignore */ "pdfjs-dist/legacy/build/pdf.mjs"
  );

  const pdf = await getDocument({
    data: new Uint8Array(file),
  }).promise;

  const pages: string[] = [];

  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
    const page = await pdf.getPage(pageNo);
    const content = await page.getTextContent();

    const pageText = content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ");

    pages.push(pageText);
  }

  return pages.join("\n").replace(/\s+/g, " ").trim();
}

// Main medical report extraction function
export async function extractReport(
  file: ArrayBuffer,
  mime: string,
  filename: string,
): Promise<Extraction> {
  console.info("[HealthTrace] Report extraction started:", {
    filename,
    mime,
    fileSize: file.byteLength,
  });

  // Validate file type
  if (mime !== "application/pdf") {
    throw new Error(
      "Currently, NLP extraction supports PDF reports only.",
    );
  }

  // Check Groq API configuration
  const apiKey = process.env["GROQ_API_KEY"];

  if (!apiKey) {
    console.error("[HealthTrace] GROQ_API_KEY is missing.");

    throw new Error("Groq API is not configured.");
  }

  // STEP 1: Extract text from PDF
  let reportText: string;

  try {
    console.info("[HealthTrace] Starting PDF text extraction...");

    reportText = await extractPdfText(file);

    console.info("[HealthTrace] PDF text extraction completed:", {
      textLength: reportText.length,
    });
  } catch (error) {
    console.error(
      "[HealthTrace] PDF text extraction failed:",
      getErrorDetails(error),
    );

    throw new Error(
      "Could not read this PDF. Please try another PDF.",
    );
  }

  // Check whether the PDF contains selectable text
  if (!reportText) {
    console.error(
      "[HealthTrace] No selectable text found in PDF. OCR is required.",
    );

    throw new Error(
      "No selectable text found in this PDF. OCR is required for scanned reports.",
    );
  }

  // STEP 2: Configure Groq
  const provider = createOpenAI({
    baseURL: "https://api.groq.com/openai/v1",
    apiKey,
  });

  // STEP 3: Send extracted medical text to the NLP model
  try {
    console.info("[HealthTrace] Sending report to Groq:", {
      model: MODEL,
      textLength: reportText.length,
    });

    const result = await generateText({
      model: provider.chat(MODEL),

      system: INSTRUCTIONS,

      output: Output.object({
        schema: extractionSchema,
      }),

      providerOptions: {
        openai: {
          strictJsonSchema: true,
        },
      },

      prompt: `
Filename: ${filename}

Extract every medical test result from this report:

${reportText}
      `,
    });

    // STEP 4: Return structured extraction results
    console.info("[HealthTrace] Groq extraction successful:", {
      filename,
      testCount: result.output.tests.length,
      isMedicalReport: result.output.is_medical_report,
    });

    return result.output;
  } catch (error) {
    console.error(
      "[HealthTrace] Groq processing failed:",
      getErrorDetails(error),
    );

    throw new Error(
      "Groq could not process this report. Please try again.",
    );
  }
}
