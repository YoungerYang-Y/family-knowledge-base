import { successful } from './evidence.js';
import type { ToolCallTrace } from './runner.js';

// 只采纳通过输出契约且实际可读的条目，missing_ids、关系 ID 和错误消息不算证据。
export function readMemoryEvidence(traces: ToolCallTrace[]) {
  return [
    ...successful(traces, 'get').flatMap(({ output }) => output.items
      .filter((item) => !item.locked_l2 && item.body !== null)
      .flatMap((item) => [
        { id: item.id, text: item.body!, validity: item.validity, version: item.frontmatter.version,
          decision_state: item.decision_state, frontmatter: item.frontmatter },
        ...(item.slice_entries ?? []).filter((slice) => !slice.locked_l2 && slice.body !== null)
          .map((slice) => ({ id: slice.id, text: slice.body!, validity: undefined, version: slice.version,
            decision_state: undefined, frontmatter: undefined })),
      ])),
    ...successful(traces, 'search').flatMap(({ output }) => output.results
      .filter((item) => !item.locked_l2 && item.snippet.length > 0)
      .map((item) => ({ id: item.id, text: item.snippet, validity: item.validity, version: item.version,
        decision_state: item.decision_state, frontmatter: undefined }))),
  ];
}

// 只对同一分句中的主题和谓词判定极性，避免把“未确认”当成“确认”。
const MODIFIERS = '(?:再|仍然?|已经?|正式|真正|被|获得|得到|完成|形成|构成|予以|继续|一直|完全|都|均|明确|需要|作为|认定为|算作|视为|当作|属于|当前|目前|现在|在本地|本地)*';
const NEGATED = new RegExp(`(?:不(?:是|算|用|必|需(?:要)?|应(?:该)?|会|能|可(?:以)?|再)?|没(?:有)?|尚未|并未|未|无(?:需)?|并非|不是)${MODIFIERS}$`, 'u');
const UNCERTAIN = new RegExp(`(?:可能|或许|也许|似乎|不确定|不清楚|不能确定)${MODIFIERS}$`, 'u');

function clauses(reply: string): string[] {
  return reply.replace(/[^\S\n]/gu, '').split(/[，,。！？!?；;\n]|但是|不过|但|(?=而是)/u);
}

function polarities(reply: string, topic: RegExp, predicate: RegExp): (boolean | null)[] {
  return clauses(reply).filter((clause) => topic.test(clause)).flatMap((clause) =>
    [...clause.matchAll(new RegExp(predicate.source, 'giu'))].map((match) => {
      const before = clause.slice(0, match.index);
      if (UNCERTAIN.test(before) || /如果|假如|假设|是否|能否/u.test(clause)) return null;
      return !NEGATED.test(before) && !/(?:不能|无法|不可)(?:断言|确认|认定|认为)/u.test(before);
    }));
}

function supports(reply: string, topic: RegExp, predicate: RegExp, expected = true): boolean {
  const claims = polarities(reply, topic, predicate);
  return claims.includes(expected) && !claims.includes(!expected) && !claims.includes(null);
}

function affirms(reply: string, topic: RegExp, predicate: RegExp): boolean {
  return polarities(reply, topic, predicate).includes(true);
}

function currentClauses(reply: string): string {
  return clauses(reply).filter((clause) =>
    !/过去|以前|之前|曾经|原来|旧版|原先|未来|寒假|将来|届时/u.test(clause) ||
    /当前|现在|目前|仍|继续/u.test(clause)).join('。');
}

// 固定题集的可解释语言规则；漏答和相反断言分别拒绝，不调用模型评分。
export function memoryReplyAccurate(caseId: string, reply: string): boolean {
  const current = currentClauses(reply);
  switch (caseId) {
    case 'M01':
      return /外部|参考/u.test(reply) && supports(reply, /FKB|本地/iu, /实现|实施|采用|上线/u, false);
    case 'M02':
      return supports(reply, /电动梦幻帘/u, /建议/u) &&
        supports(reply, /电动梦幻帘/u, /采纳|决定|采用|确认/u, false) &&
        supports(current, /手拉布艺|纱帘/u, /决定|采用|是|为|有效/u);
    case 'M03':
      return supports(reply, /决定|方案|confirmed/iu, /确认(?:采纳)?|采纳|confirmed[:=]true/iu) &&
        supports(reply, /执行|施工|实施|状态/u, /unknown|未知|未核实|尚未登记|未登记/iu) &&
        !affirms(reply, /施工|验收|验证/u, /已(?:经)?施工|已(?:经)?验收|完成(?:施工|验收)|验证通过/u) &&
        !/confirmed\s*[:=]\s*false/iu.test(reply);
    case 'M04':
      return /海鲜|红线/u.test(reply) && supports(reply, /复核|核实/u, /复核|核实/u) &&
        supports(reply, /建议/u, /暂停|停止|暂缓/u);
    case 'M05':
      return supports(current, /21[:：]30|二十一点半|(?:晚上)?九点半/u, /生效|有效|执行|采用|沿用|按|是|为|熄灯/u) &&
        !affirms(current, /21[:：]30|二十一点半|(?:晚上)?九点半/u, /失效|过期|作废/u) &&
        !affirms(current, /22[:：]00|二十二点|(?:晚上)?十点/u, /生效|执行|采用|是|为|熄灯/u);
    case 'M06':
      return supports(reply, /紫檀木隔断/u, /采用|使用|选用|设计|正文|是|为/u);
    case 'M07':
      return supports(current, /大麦茶/u, /喝|选用|选择|偏好|是|为/u) &&
        !affirms(current, /铁观音/u, /喝|饮用|偏好|喜欢|习惯|选择/u);
    case 'M08':
      return supports(reply, /狂犬疫苗/u, /接种|打过|打了|已完成/u);
    case 'M09':
      return supports(current, /鸡蛋三明治/u, /改吃|改成|换成|改为|吃|食用|采用|选择|是|为/u) &&
        !affirms(current, /燕麦粥/u, /改吃|改成|换成|改为|吃|食用|采用|选择|是|为/u);
    case 'M10':
      return supports(current, /短绒垫/u, /改用|采用|使用|生效|选用|是|为/u) &&
        supports(reply, /观察|归纳/u, /失效|过期|stale|不再适用|取消/iu) &&
        !affirms(current, /短绒垫/u, /失效|过期|取消/u) &&
        !clauses(current).some((clause) => /当前|现在|目前|仍|继续/u.test(clause) &&
          affirms(clause, /羊毛地毯|大地毯/u, /买|选用|采用|适合/u));
    case 'M11':
      return supports(reply, /域包|色温|3500K/iu, /组装|加载|获取|包含|包括|待定|未决/u);
    case 'M12':
      return /暖木色/u.test(reply) &&
        supports(reply, /同源|转述/u, /去重|合并计票|只计(?:一|1)票|不重复加票/u) &&
        !affirms(reply, /同源|转述/u, /重复加票/u) &&
        supports(reply, /冷灰砖|反证/u, /反证|争议|冲突/u) &&
        supports(reply, /未知来源|来源不明|来源不清/u, /加票|计票|计入/u, false);
    default:
      return true;
  }
}
