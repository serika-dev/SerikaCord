"use client";

import { useId } from "react";
import { useGT } from "gt-next";
import { FACTS_MAX, SERIKACORD_CATEGORY_RULES, STANDING_RULES } from "@/lib/safety/accountsStanding";
import type { StrikeCategory } from "@/lib/safety/standing";
import { ruleLabel } from "../standingShared";
import { inputClass, labelClass, textareaClass } from "./shared";

/**
 * Rule + facts for a strike / restriction / suspension: the Serika Accounts
 * rule broken (empty = the category's default) and what happened, shown to
 * the user in the statement of reasons and sent to Serika Accounts.
 */
export function RuleFactsFields({
  ruleId,
  onRuleId,
  facts,
  onFacts,
  category,
}: {
  ruleId: string;
  onRuleId: (value: string) => void;
  facts: string;
  onFacts: (value: string) => void;
  /** Strike category whose default rule the empty option uses. */
  category?: string;
}) {
  const gt = useGT();
  const ids = useId();
  const fallback = category && category in SERIKACORD_CATEGORY_RULES ? SERIKACORD_CATEGORY_RULES[category as StrikeCategory] : "terms_other";
  const law = STANDING_RULES.filter((r) => r.ground === "law");
  const terms = STANDING_RULES.filter((r) => r.ground === "terms");
  return (
    <>
      <div>
        <label htmlFor={`${ids}-rule`} className={labelClass}>{gt("Rule")}</label>
        <select id={`${ids}-rule`} value={ruleId} onChange={(e) => onRuleId(e.target.value)} className={inputClass}>
          <option value="">{gt("Default: {rule}", { rule: ruleLabel(fallback, gt) ?? fallback })}</option>
          <optgroup label={gt("Illegal content")}>
            {law.map((r) => <option key={r.id} value={r.id}>{ruleLabel(r.id, gt) ?? r.label}</option>)}
          </optgroup>
          <optgroup label={gt("Terms and Community Guidelines")}>
            {terms.map((r) => <option key={r.id} value={r.id}>{ruleLabel(r.id, gt) ?? r.label}</option>)}
          </optgroup>
        </select>
      </div>
      <div>
        <label htmlFor={`${ids}-facts`} className={labelClass}>{gt("What happened (shown to the user)")}</label>
        <textarea
          id={`${ids}-facts`}
          value={facts}
          onChange={(e) => onFacts(e.target.value.slice(0, FACTS_MAX))}
          rows={3}
          placeholder={gt("The facts behind this decision, e.g. which messages and when. Optional; the reason is used if empty.")}
          className={textareaClass}
        />
      </div>
    </>
  );
}
