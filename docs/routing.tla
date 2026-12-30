------------------------------ MODULE routing ------------------------------
(* Routing decision flow for model-router.
   Finite abstraction of src/intake.ts + src/router.ts:
   inputs -> llmScoring / backend kill switches -> judge ok/fail ->
   keyword fallback -> ask-human / plan-first gates -> tier rules.

   Boolean signals stand in for the real thresholds:
     kwLow      readiness < 5
     kwThin     readiness < 8
     kwOpus     keyword size rules demand Opus
     kwHaikuSz  keyword size rules would allow Haiku
     jHaikuOk   judged effort xs/s, risk low, confidence high
     jHighRisk  judged risk high
     jLowConf   judged confidence low
     jNeedsPlan judged needsPlan
     jSizeCut   judged files >= judgeOpusFiles OR lines >= judgeOpusLines
     jGap       judged needs_decision gap
     jFeature   judged type feature or refactor
     jPlanWhy   judged plan-first reason (low confidence, any gap, or needsPlan)
     riskPath   a named path matches a risk regex
*)
EXTENDS TLC

VARIABLES
  pc,
  llmScoring, askHuman, planFirst, haikuRouting, riskTierBump, backendsOff,
  judgeOk,
  kwLow, kwThin, kwBlocked, kwOpus, kwHaikuSz,
  jHaikuOk, jHighRisk, jLowConf, jNeedsPlan, jSizeCut, jGap, jFeature, jPlanWhy,
  riskPath,
  usedJudge, usedKeyword,
  action, tier

vars == << pc, llmScoring, askHuman, planFirst, haikuRouting, riskTierBump, backendsOff,
           judgeOk, kwLow, kwThin, kwBlocked, kwOpus, kwHaikuSz,
           jHaikuOk, jHighRisk, jLowConf, jNeedsPlan, jSizeCut, jGap, jFeature, jPlanWhy,
           riskPath, usedJudge, usedKeyword, action, tier >>

Bool == {TRUE, FALSE}

Init ==
  /\ pc = "start"
  /\ llmScoring \in Bool
  /\ askHuman \in Bool
  /\ planFirst \in Bool
  /\ haikuRouting \in Bool
  /\ riskTierBump \in Bool
  /\ backendsOff \in Bool
  /\ judgeOk \in Bool
  /\ kwLow \in Bool
  /\ kwThin \in Bool
  /\ kwBlocked \in Bool
  /\ kwOpus \in Bool
  /\ kwHaikuSz \in Bool
  /\ jHaikuOk \in Bool
  /\ jHighRisk \in Bool
  /\ jLowConf \in Bool
  /\ jNeedsPlan \in Bool
  /\ jSizeCut \in Bool
  /\ jGap \in Bool
  /\ jFeature \in Bool
  /\ jPlanWhy \in Bool
  /\ riskPath \in Bool
  /\ usedJudge = FALSE
  /\ usedKeyword = FALSE
  /\ action = "none"
  /\ tier = "none"
  \* Keyword thin includes low readiness. Haiku-sized work is not already Opus.
  /\ (kwLow => kwThin)
  /\ (kwOpus => ~kwHaikuSz)
  \* Judged Haiku needs high confidence, so it is not low confidence.
  /\ (jHaikuOk => ~jLowConf)
  /\ (jHaikuOk => ~jHighRisk)
  \* plan-first reason is true when confidence is low or a plan is needed.
  /\ (jLowConf => jPlanWhy)
  /\ (jNeedsPlan => jPlanWhy)
  /\ (jGap => jPlanWhy)

JudgeSucceeds == llmScoring /\ ~backendsOff /\ judgeOk

Score ==
  /\ pc = "start"
  /\ pc' = "scored"
  /\ IF JudgeSucceeds
       THEN /\ usedJudge' = TRUE
            /\ usedKeyword' = FALSE
       ELSE /\ usedJudge' = FALSE
            /\ usedKeyword' = TRUE
  /\ UNCHANGED << llmScoring, askHuman, planFirst, haikuRouting, riskTierBump, backendsOff,
                  judgeOk, kwLow, kwThin, kwBlocked, kwOpus, kwHaikuSz,
                  jHaikuOk, jHighRisk, jLowConf, jNeedsPlan, jSizeCut, jGap, jFeature, jPlanWhy,
                  riskPath, action, tier >>

AskNow ==
  IF usedJudge THEN jGap ELSE (kwBlocked \/ kwLow)

PlanNow ==
  IF usedJudge THEN jPlanWhy ELSE kwThin

Gate ==
  /\ pc = "scored"
  /\ pc' = "gated"
  /\ IF askHuman /\ AskNow
       THEN /\ action' = "ask-human"
            /\ tier' = "none"
       ELSE IF planFirst /\ PlanNow
         THEN /\ action' = "plan-first"
              /\ tier' = "sonnet"
         ELSE /\ action' = "run"
              /\ tier' = "none"
  /\ UNCHANGED << llmScoring, askHuman, planFirst, haikuRouting, riskTierBump, backendsOff,
                  judgeOk, kwLow, kwThin, kwBlocked, kwOpus, kwHaikuSz,
                  jHaikuOk, jHighRisk, jLowConf, jNeedsPlan, jSizeCut, jGap, jFeature, jPlanWhy,
                  riskPath, usedJudge, usedKeyword >>

JudgedSized ==
  IF jNeedsPlan /\ jSizeCut THEN "opus"
  ELSE IF jFeature THEN "sonnet"
  ELSE IF jHaikuOk /\ ~jHighRisk THEN "haiku"
  ELSE "sonnet"

KeywordSized ==
  IF kwOpus THEN "opus"
  ELSE IF kwHaikuSz /\ ~kwThin THEN "haiku"
  ELSE "sonnet"

\* riskTierBump lifts Haiku to Sonnet. It never raises Sonnet or Opus.
BumpRisk(t) == IF riskTierBump /\ riskPath /\ t = "haiku" THEN "sonnet" ELSE t

FloorHaiku(t) == IF ~haikuRouting /\ t = "haiku" THEN "sonnet" ELSE t

PickTier ==
  /\ pc = "gated"
  /\ pc' = "done"
  /\ IF action = "run"
       THEN tier' = FloorHaiku(BumpRisk(IF usedJudge THEN JudgedSized ELSE KeywordSized))
       ELSE UNCHANGED tier
  /\ UNCHANGED << llmScoring, askHuman, planFirst, haikuRouting, riskTierBump, backendsOff,
                  judgeOk, kwLow, kwThin, kwBlocked, kwOpus, kwHaikuSz,
                  jHaikuOk, jHighRisk, jLowConf, jNeedsPlan, jSizeCut, jGap, jFeature, jPlanWhy,
                  riskPath, usedJudge, usedKeyword, action >>

Done ==
  /\ pc = "done"
  /\ UNCHANGED vars

Next == Score \/ Gate \/ PickTier \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pc \in {"start", "scored", "gated", "done"}
  /\ action \in {"none", "ask-human", "plan-first", "run"}
  /\ tier \in {"none", "haiku", "sonnet", "opus"}

JudgedOpusNeedsPlanAndSize ==
  pc = "done" /\ usedJudge /\ action = "run" /\ tier = "opus"
    => (jNeedsPlan /\ jSizeCut)

KeywordOpusNeedsSize ==
  pc = "done" /\ usedKeyword /\ action = "run" /\ tier = "opus"
    => kwOpus

LowConfidenceAloneNeverOpus ==
  pc = "done" /\ usedJudge /\ jLowConf /\ ~(jNeedsPlan /\ jSizeCut)
    => tier /= "opus"

DefaultFlagsNeverStop ==
  pc = "done" /\ ~askHuman /\ ~planFirst
    => action = "run"

JudgeFailureFallsBackToKeyword ==
  pc /= "start" /\ llmScoring /\ (~judgeOk \/ backendsOff)
    => usedKeyword /\ ~usedJudge

LlmScoringOffUsesKeyword ==
  pc /= "start" /\ ~llmScoring
    => usedKeyword /\ ~usedJudge

DefaultNeverHaiku ==
  pc = "done" /\ action = "run" /\ ~haikuRouting
    => tier /= "haiku"
=============================================================================
