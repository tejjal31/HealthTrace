
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, Output } from "ai";
import { z } from "zod";
import { createCanvas } from "@napi-rs/canvas";
import { createWorker } from "tesseract.js";

const MODEL = "qwen/qwen3.8-27b";
const MAX_OCR_PAGES = 20;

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

async function extractPdfText(file: ArrayBuffer): Promise<string> {
  const { getDocument } = await import(
    /* @vite-ignore */ "pdfjs-dist/legacy/build/pdf.mjs"
  );

  const loadingTask = getDocument({
    data: new Uint8Array(file),
  });

  const pdf = await loadingTask.promise;

  const pages: string[] = [];
  let ocrWorker: Awaited<ReturnType<typeof createWorker>> | null = null;

  try {
    if (pdf.numPages > MAX_OCR_PAGES) {
      // Text-based PDFs can still be processed without OCR.
      console.info(
        `[HealthTrace] PDF has ${pdf.numPages} pages.`,
      );
    }

    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
      const page = await pdf.getPage(pageNo);
      const content = await page.getTextContent();

      const pageText = content.items
        .map((item) => ("str" in item ? item.str : ""))
        .join(" ")
        .trim();

      // Use selectable PDF text whenever available.
      if (pageText.length > 20) {
        pages.push(pageText);
        continue;
      }

      // OCR fallback for scanned pages.
      if (pdf.numPages > MAX_OCR_PAGES) {
        throw new Error(
          `Scanned PDF exceeds the ${MAX_OCR_PAGES}-page OCR limit.`,
        );
      }

      console.info(
        `[HealthTrace] Starting OCR on page ${pageNo}/${pdf.numPages}`,
      );

      if (!ocrWorker) {
        ocrWorker = await createWorker("eng");
      }

      const viewport = page.getViewport({ scale: 2 });

      const canvas = createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height),
      );

      const context = canvas.getContext("2d");

      await page.render({
        canvas: canvas as any,
        canvasContext: context as any,
        viewport,
      }).promise;

      const imageBuffer = canvas.toBuffer("image/png");

      const ocrResult = await ocrWorker.recognize(imageBuffer);
      const recognizedText = ocrResult.data.text.trim();

      console.info(
        `[HealthTrace] OCR completed on page ${pageNo}. Characters: ${recognizedText.length}`,
      );

      pages.push(recognizedText);
    }
  } finally {
    if (ocrWorker) {
      await ocrWorker.terminate();
    }

    await loadingTask.destroy();
  }

  return pages.join("\n").replace(/\s+/g, " ").trim();
}

export async function extractReport(
  file: ArrayBuffer,
  mime: string,
  filename: string,
): Promise<Extraction> {
  console.info("[HealthTrace] Extraction started:", {
    filename,
    mime,
    fileSize: file.byteLength,
  });

  if (mime !== "application/pdf") {
    throw new Error(
      "Currently, NLP extraction supports PDF reports only.",
    );
  }

  const apiKey = process.env["GROQ_API_KEY"];

  if (!apiKey) {
    console.error("[HealthTrace] GROQ_API_KEY is missing.");
    throw new Error("Groq API is not configured.");
  }

  // STEP 1: PDF text extraction or OCR
  let reportText: string;

  try {
    console.info("[HealthTrace] Reading PDF...");

    reportText = await extractPdfText(file);

    console.info("[HealthTrace] PDF reading completed:", {
      textLength: reportText.length,
    });
  } catch (error) {
    console.error("[HealthTrace] PDF/OCR error:", error);

    throw new Error(
      error instanceof Error
        ? error.message
        : "Could not read this PDF. Please try another report.",
    );
  }

  if (!reportText) {
    throw new Error(
      "No readable text found, even after OCR. Please upload a clearer PDF.",
    );
  }

  // STEP 2: Configure Groq
  const provider = createOpenAI({
    baseURL: "https://api.groq.com/openai/v1",
    apiKey,
  });

  // STEP 3: NLP-based structured extraction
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

    console.info("[HealthTrace] Extraction successful:", {
      filename,
      testCount: result.output.tests.length,
      isMedicalReport: result.output.is_medical_report,
    });

    return result.output;
  } catch (error) {
    console.error("[HealthTrace] Groq processing failed:", error);

    throw new Error(
      "Groq could not process this report. Please try again.",
    );
  }
}
