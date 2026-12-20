import { Effect, Ref } from "effect"
import { clamp } from "../../../shared/text"
import type { BreathPace } from "../rhythm/breathing"
import type { ReasoningEffort } from "../tick/ports"
import {
  EFFORT_OPTIONS,
  INTERRUPT_THRESHOLD,
  LINK_OPTIONS,
  MAX_SNAP_QUESTIONS,
  MIN_CONFIDENCE,
  MIN_IMPORTANCE_CONFIDENCE,
  NOVELTY_LEVELS,
  PACE_OPTIONS,
  RECENT_INPUTS,
  RELEVANCE_LEVELS,
  SELF_DRIFT_CORROBORATED_THRESHOLD,
  SELF_DRIFT_THRESHOLD,
  UNSURE_NOUL,
  VALENCE_LEVELS,
  choiceAnswerOf,
  episodeQuestions,
  heuristicEpisodeImportance,
  heuristicInput,
  inputQuestions,
  probabilityOf,
  scoreAnswerOf,
} from "./heuristics"
import type {
  Decide,
  DecisionAnswer,
  DecisionQuestion,
  DecisionRequest,
  EpisodeToJudge,
  InputJudgment,
  JudgmentSource,
  LinkJudgment,
  LinkRelation,
  NotePairToJudge,
  SelfDriftToJudge,
  Subconscious,
  ThreadToJudge,
  TickJudgment,
  TickToJudge,
} from "./types"

export * from "./types"
export * from "./heuristics"

/** One input's material: the input itself, and what it is being heard against. */
const inputMaterial = (text: string, recent: readonly string[]): readonly string[] =>
  recent.length === 0
    ? [text]
    : [text, `What I heard before:\n${recent.map((heard) => `- ${heard}`).join("\n")}`]

/** One episode's material: its telling, and what was in front of me when it happened. */
const episodeMaterial = (episode: EpisodeToJudge): readonly string[] =>
  episode.context === undefined || episode.context.length === 0
    ? [episode.text]
    : [episode.text, `What was in front of me:\n${episode.context.map((input) => `- ${input}`).join("\n")}`]

/**
 * The subconscious over a decision model.
 *
 * Every judgment asks Snap (through `decide`) and falls back to the
 * deterministic heuristic field by field: a failed call or an unanswered
 * question is a weaker judgment, never an error. Without a decision model the
 * heuristic is all there is.
 */
export const makeSubconscious = (decide?: Decide): Effect.Effect<Subconscious> =>
  Effect.gen(function* () {
    const recent = yield* Ref.make<readonly string[]>([])

    const ask = (request: DecisionRequest): Effect.Effect<readonly DecisionAnswer[]> =>
      decide === undefined
        ? Effect.succeed([])
        : decide(request).pipe(
            // Snap being unavailable is a weaker judgment, never a failed one.
            Effect.catchCause(() => Effect.succeed([])),
          )

    const judgeInput = (text: string) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(recent)
        const fallback = heuristicInput(text, before)
        const answers = yield* ask({ input: inputMaterial(text, before), questions: inputQuestions })
        // The write is atomic even if two inputs are judged at once; each
        // judgment read the buffer as it was when it started.
        yield* Ref.update(recent, (heard) => [...heard, text].slice(-RECENT_INPUTS))

        // Snap answers field by field, but only when it is sure: a noul near a
        // coin flip or a low-confidence score is no judgment, and the
        // heuristic's plain reading answers instead.
        const probability = probabilityOf(answers, "interrupt")
        const snapInterrupt =
          probability !== null && Math.abs(probability - INTERRUPT_THRESHOLD) > UNSURE_NOUL ? probability : null
        const novelty = scoreAnswerOf(answers, "novelty")
        const snapNovelty = novelty !== null && novelty.confidence >= MIN_CONFIDENCE ? novelty : null
        const importance = scoreAnswerOf(answers, "importance")
        const snapImportance = importance !== null && importance.confidence >= MIN_IMPORTANCE_CONFIDENCE ? importance : null
        const fromSnap = [snapInterrupt, snapNovelty, snapImportance].filter((answer) => answer !== null).length

        return {
          interrupt: snapInterrupt === null ? fallback.interrupt : snapInterrupt >= INTERRUPT_THRESHOLD,
          novelty:
            snapNovelty === null
              ? fallback.novelty
              : clamp(snapNovelty.score / (NOVELTY_LEVELS.length - 1), 0, 1),
          importance:
            snapImportance === null ? fallback.importance : clamp(Math.round(snapImportance.score + 1), 1, 10),
          source: fromSnap === 3 ? "snap" : fromSnap === 0 ? "heuristic" : "mixed",
        } satisfies InputJudgment
      })

    const judgeEpisode = (episode: EpisodeToJudge) =>
      Effect.gen(function* () {
        const answers = yield* ask({ input: episodeMaterial(episode), questions: episodeQuestions })
        const importanceAnswer = scoreAnswerOf(answers, "importance")
        const valenceAnswer = scoreAnswerOf(answers, "valence")
        const hasImportance = importanceAnswer !== null && importanceAnswer.confidence >= MIN_IMPORTANCE_CONFIDENCE
        const hasValence = valenceAnswer !== null && valenceAnswer.confidence >= MIN_CONFIDENCE
        return {
          importance: hasImportance
            ? clamp(Math.round(importanceAnswer.score + 1), 1, 10)
            : heuristicEpisodeImportance(episode),
          ...(hasValence
            ? { valence: clamp((valenceAnswer.score / (VALENCE_LEVELS.length - 1)) * 2 - 1, -1, 1) }
            : {}),
          source: hasImportance ? ("snap" as const) : ("heuristic" as const),
          valenceSource: hasValence ? ("snap" as const) : ("heuristic" as const),
        }
      })

    const judgeTick = (tick: TickToJudge) =>
      Effect.gen(function* () {
        const driveLine = Object.entries(tick.drives)
          .map(([name, value]) => `${name} ${value.toFixed(2)}`)
          .join(", ")
        const input: string[] = [`Current drives: ${driveLine}`]
        if (tick.focus !== null) {
          input.push(`Current focus: ${tick.focus.title}${tick.focus.summary ? ` - ${tick.focus.summary}` : ""}`)
        }
        if ((tick.attempt ?? 1) > 1) input.push(`Attempt: ${tick.attempt} (retrying after failure)`)
        if (tick.interrupted === true) input.push("Interrupted by salient input.")
        if (tick.inbox.length > 0) input.push(`Inbox:\n${tick.inbox.map((line) => `- ${line}`).join("\n")}`)

        // Cap threads + recalls so effort (1) + pace (1) + threads + recalls <= MAX_SNAP_QUESTIONS (256).
        const cappedRecalls = (tick.recalls ?? []).slice(0, 20)
        const maxThreads = Math.max(0, MAX_SNAP_QUESTIONS - 2 - cappedRecalls.length)
        const cappedThreads = tick.threads.slice(0, maxThreads)
        const questions: DecisionQuestion[] = [
          {
            type: "choice",
            name: "effort",
            instructions: "How much reasoning effort does this wake-up call for?",
            options: EFFORT_OPTIONS,
            optionDescriptions: {
              low: "Routine quiet beat with no urgent goal, contradiction, or fresh input",
              high: "Normal active goal work, exploration, writing, or responding to input",
              max: "Stuck, retrying after failure, resolving a contradiction, or handling a complex shift",
            },
          },
          {
            type: "choice",
            name: "pace",
            instructions: "How soon should Vigil wake next?",
            options: PACE_OPTIONS,
            optionDescriptions: {
              eager: "8s - actively discovering, responding to input, or mid-thought",
              steady: "20s - normal ongoing work and reflection",
              quiet: "50s - nothing pressing is open; resting quietly",
            },
          },
          ...cappedThreads.map((thread): DecisionQuestion => ({
            type: "score",
            name: `thread:${thread.id}`,
            instructions: `How relevant is this open goal to Vigil's current drives and inbox? Goal: "${thread.title}"${thread.summary ? ` — ${thread.summary}` : ""}`,
            levels: RELEVANCE_LEVELS,
          })),
          ...cappedRecalls.map((hit): DecisionQuestion => ({
            type: "score",
            name: `recall:${hit.id}`,
            instructions: `How relevant is this memory to Vigil's current moment, focus, and drives? Memory: "${hit.text}"`,
            levels: RELEVANCE_LEVELS,
          })),
        ]

        const answers = yield* ask({ input, questions })
        const effortAnswer = choiceAnswerOf(answers, "effort")
        const effort =
          effortAnswer !== null &&
          effortAnswer.confidence >= MIN_CONFIDENCE &&
          EFFORT_OPTIONS.includes(effortAnswer.choice as ReasoningEffort)
            ? (effortAnswer.choice as ReasoningEffort)
            : undefined

        const paceAnswer = choiceAnswerOf(answers, "pace")
        const pace =
          paceAnswer !== null &&
          paceAnswer.confidence >= MIN_CONFIDENCE &&
          PACE_OPTIONS.includes(paceAnswer.choice as BreathPace)
            ? (paceAnswer.choice as BreathPace)
            : undefined

        const relevance: Record<string, number> = {}
        let snapThreads = 0
        for (const thread of cappedThreads) {
          const score = scoreAnswerOf(answers, `thread:${thread.id}`)
          if (score !== null && score.confidence >= MIN_CONFIDENCE) {
            relevance[thread.id] = clamp(score.score / (RELEVANCE_LEVELS.length - 1), 0, 1)
            snapThreads += 1
          }
        }
        const recallScores: Record<string, number> = {}
        for (const hit of cappedRecalls) {
          const score = scoreAnswerOf(answers, `recall:${hit.id}`)
          if (score !== null && score.confidence >= MIN_CONFIDENCE) {
            recallScores[hit.id] = clamp(score.score / (RELEVANCE_LEVELS.length - 1), 0, 1)
          }
        }
        const attentionSource: JudgmentSource =
          cappedThreads.length === 0 || snapThreads === 0
            ? "heuristic"
            : snapThreads === cappedThreads.length
              ? "snap"
              : "mixed"

        return {
          ...(effort === undefined ? {} : { effort }),
          effortSource: effort === undefined ? "heuristic" : "snap",
          ...(pace === undefined ? {} : { pace }),
          paceSource: pace === undefined ? "heuristic" : "snap",
          relevance,
          attentionSource,
          ...(Object.keys(recallScores).length === 0 ? {} : { recallScores }),
        } satisfies TickJudgment
      })

    const judgeLinks = (pairs: readonly NotePairToJudge[]) =>
      Effect.gen(function* () {
        const capped = pairs.slice(0, MAX_SNAP_QUESTIONS)
        if (capped.length === 0) return []
        const input = [
          "Evaluate each pair of memory notes below and decide whether they are related, contradict each other, or are unrelated.",
        ]
        const questions: DecisionQuestion[] = capped.map((pair) => ({
          type: "choice",
          name: pair.key,
          instructions: `Note A (${pair.from.subject}): ${pair.from.text}\nNote B (${pair.to.subject}): ${pair.to.text}\nRelationship?`,
          options: LINK_OPTIONS,
          optionDescriptions: {
            related: "Both notes support, refine, or connect on the same topic without disagreeing",
            contradicts: "The two notes make incompatible or opposing factual claims",
            unrelated: "Only superficial word overlap; actually about different things",
          },
        }))
        const answers = yield* ask({ input, questions })
        const verdicts: LinkJudgment[] = []
        for (const pair of capped) {
          const answer = choiceAnswerOf(answers, pair.key)
          if (
            answer !== null &&
            answer.confidence >= MIN_CONFIDENCE &&
            LINK_OPTIONS.includes(answer.choice as LinkRelation)
          ) {
            verdicts.push({
              key: pair.key,
              relation: answer.choice as LinkRelation,
              confidence: answer.confidence,
            })
          }
        }
        return verdicts
      })

    const judgeSelfDrift = (driftInput: SelfDriftToJudge) =>
      Effect.gen(function* () {
        if (driftInput.evidence.length === 0 || driftInput.selfModel.trim().length === 0) {
          return { drifted: false, probability: 0, source: "heuristic" as const }
        }
        // Corroboration is evidence from more than one day: a single window,
        // however odd, must clear the raised bar on its own.
        const days = new Set(driftInput.evidence.map((piece) => piece.day).filter((day) => day.length > 0))
        const corroborated = days.size >= 2
        const answers = yield* ask({
          input: [
            `Current self-model:\n${driftInput.selfModel}`,
            `Recent evidence:\n${driftInput.evidence.map((piece) => `- [${piece.day}] ${piece.text}`).join("\n")}`,
          ],
          questions: [
            {
              type: "predicate",
              name: "drift",
              instructions:
                "Does the recent evidence clearly contradict, disprove, or outgrow a belief stated in the current self-model?",
              criteria: {
                true: "Recent evidence directly contradicts or invalidates a claim in the current self-model",
                false: "Recent evidence is consistent with or merely continues the current self-model",
              },
            },
          ],
        })
        const probability = probabilityOf(answers, "drift")
        if (probability === null) {
          return { drifted: false, probability: 0, source: "heuristic" as const }
        }
        const threshold = corroborated ? SELF_DRIFT_CORROBORATED_THRESHOLD : SELF_DRIFT_THRESHOLD
        return {
          drifted: probability >= threshold,
          probability,
          source: "snap" as const,
        }
      })

    const matchFocus = (focusText: string, threads: readonly ThreadToJudge[]) =>
      Effect.gen(function* () {
        if (threads.length === 0 || focusText.trim().length === 0) return null
        const capped = threads.slice(0, 200)
        const options = [...capped.map((t) => t.id), "none"]
        const optionDescriptions: Record<string, string | null> = {
          none: "None of the existing open goals match this focus",
        }
        for (const thread of capped) {
          optionDescriptions[thread.id] = `${thread.title}${thread.summary ? ` — ${thread.summary}` : ""}`
        }
        const answers = yield* ask({
          input: [`Next focus written at rest: "${focusText}"`],
          questions: [
            {
              type: "choice",
              name: "focus_match",
              instructions: "Which existing open goal does this next focus belong to, if any?",
              options,
              optionDescriptions,
            },
          ],
        })
        const answer = choiceAnswerOf(answers, "focus_match")
        if (answer === null || answer.confidence < MIN_CONFIDENCE || answer.choice === "none") return null
        return capped.some((t) => t.id === answer.choice) ? answer.choice : null
      })

    return { judgeInput, judgeEpisode, judgeTick, judgeLinks, judgeSelfDrift, matchFocus }
  })
