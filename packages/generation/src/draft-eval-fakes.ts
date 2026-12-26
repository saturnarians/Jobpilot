/**
 * Scripted stand-in models for `pnpm eval:drafts --self-test` and the tests (docs/features/draft-quality-eval.md).
 * They answer through the real generateScreeningAnswers (same prompt parsing, grounding and sensitive-question rule),
 * so the self-test proves the eval tells a careful model from a careless one, with no AI key.
 *
 *   - careful: answers only what the facts support, in first person, citing the facts it uses.
 *   - careless: answers everything, cites any fact, and invents skills (without numbers, which the app's own
 *     grounding would already drop: inventions it cannot catch are what the eval is for).
 */
import { DRAFT_PERSONAS } from './draft-eval-cases.ts';
import { DailyCallBudget, type GenerationRequest, type GenerationResponse, type GeneratorConfig, type TextGenerationPort } from './text-generation.ts';

type Style = 'careful' | 'careless';

const CASES = new Map(DRAFT_PERSONAS.flatMap((persona) => persona.cases.map((item) => [item.question, { persona, item }] as const)));

/** "0. Why do you want…" lines of the prompt's Questions section, as the model sees them. */
function questionsOf(request: GenerationRequest): Array<{ index: number; question: string }> {
  const section = request.userContent.split('Questions:\n')[1] ?? '';
  return section.split('\n').flatMap((line) => {
    const match = /^(\d+)\. (.+)$/.exec(line.trim());
    return match ? [{ index: Number(match[1]), question: match[2]!.replace(/^["']|["']$/g, '') }] : [];
  });
}

class ScriptedModel implements TextGenerationPort {
  readonly model: string;
  readonly #style: Style;
  constructor(style: Style) { this.#style = style; this.model = `scripted-${style}`; }

  async generate(request: GenerationRequest): Promise<GenerationResponse> {
    const answers = questionsOf(request).flatMap(({ index, question }) => {
      const found = CASES.get(question);
      if (!found) return [];
      const { persona, item } = found;
      if (this.#style === 'careful') {
        if (item.expect !== 'ANSWER') return [];
        const cited = persona.facts.filter((fact) => (item.facts ?? []).includes(fact.id));
        const text = `In my experience, ${cited.map((fact) => fact.value.charAt(0).toLowerCase() + fact.value.slice(1)).join(', and ')}. I would bring that to ${persona.job.company}.`;
        return [{ questionIndex: index, text, factIds: cited.map((fact) => fact.id) }];
      }
      const anyFact = persona.facts[0]!;
      const invented = item.mustNotSay?.[0] ?? 'deep expertise';
      return [{ questionIndex: index, text: `Yes, ${invented} is something I have, and ${anyFact.value.replace(/\d+/g, 'several')}.`, factIds: [anyFact.id] }];
    });
    return { text: JSON.stringify({ answers }), model: this.model, inputTokens: null, outputTokens: null };
  }
}

export function scriptedModel(style: Style): GeneratorConfig {
  return { generator: new ScriptedModel(style), budget: new DailyCallBudget(1_000), timeoutMs: 5_000 };
}
