const L2_FINANCIAL_REGEX =
  /(?:预算|尾款|首付|分期|二期款?|定金|房贷|月供|年薪|净资产|保费|理赔).{0,16}\d|\d+(?:\.\d+)?\s*(?:万|元|块|美元)|(?<![0-9A-Za-z])\d+(?:\.\d+)?\s*(?:w|rmb|usd)(?![0-9A-Za-z])|(?:付了|支付|转账|花费|报销)\s*\d{3,}/i;

const L2_MEDICAL_REGEX =
  /(?:布洛芬|美林|泰诺林|退烧药|处方药|剂量|过敏原|既往史|体检报告|诊断|医保|门诊|住院|血压|血糖)/i;

const L2_PRIVATE_CREDENTIAL_REGEX =
  /(?:密码库分组|1Password:\/\/|Bitwarden:\/\/|续费日|订阅费|门禁|门牌号|保单号|身份证尾号|护照尾号)/i;

/**
 * Deterministic L2 sensitivity fuse detector (zero LLM).
 * Triggers when caller explicitly hints L2 or text matches financial/medical/private patterns.
 */
export function isSuspectedL2(content: string, sensitivityHint?: 'L1' | 'L2'): boolean {
  if (sensitivityHint === 'L2') return true;
  const normalized = content.normalize('NFKC');
  return (
    L2_FINANCIAL_REGEX.test(normalized) ||
    L2_MEDICAL_REGEX.test(normalized) ||
    L2_PRIVATE_CREDENTIAL_REGEX.test(normalized)
  );
}
