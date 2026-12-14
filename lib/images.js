// lib/images.js — the emulated image pipeline: the model writes SVG markup.
// Shared by the images route (direct generations) and the Responses API's
// image_generation built-in tool.

import crypto from "node:crypto";
import { generateOne } from "./generate.js";

/**
 * Generate one SVG image from a text prompt. Throws when the model doesn't
 * produce SVG — callers treat that as an upstream failure.
 * @param {string} promptText
 * @returns {Promise<string>} svg markup
 */
export async function generateImage(promptText) {
  const { text } = await generateOne({
    messages: [{ role: "user", content: `You are an SVG artist. Produce an SVG image for this request, replying with ONLY the SVG markup (no prose, no fences):\n${promptText}` }],
  }, undefined, `img:${crypto.randomUUID()}`);
  const m = /<svg[\s\S]*<\/svg>/.exec(text)?.[0];
  if (!m) throw new Error("model did not return SVG");
  return m;
}
