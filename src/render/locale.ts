/** Language is a renderer setting. Protocol fields and user text are never translated. */
export const isChinese = process.env.CODEX_HUD_LANG === 'zh';

export function text(en: string, zh: string): string {
  return isChinese ? zh : en;
}

/** Only for the HUD's own enumerated settings, never for user text. */
const settingWords = new Map([
  ['mode', '视图'], ['details', '详情'], ['tools', '工具文字'], ['layout', '布局'],
  ['filter', '筛选'], ['group', '分组'], ['label', '标签'], ['pinned', '置顶'],
  ['single', '单会话'], ['overview', '总览'], ['compact', '紧凑'], ['full', '完整'],
  ['off', '关闭'], ['targets', '目标'], ['standard', '标准'], ['coexist', '共存'],
  ['project', '项目'], ['status', '状态'], ['true', '开启'], ['false', '关闭'],
  ['all', '全部'], ['attention', '待处理'], ['running', '进行中'], ['waiting', '等待中'],
  ['completed', '已完成'], ['live', '在线'], ['active', '活跃'], ['unread', '未读'],
  ['env', '环境变量'], ['preferences', '偏好设置'], ['default', '默认'], ['config', '配置文件'], ['cli', '启动参数'],
]);

export function settingWord(value: string): string {
  return isChinese ? settingWords.get(value) ?? value : value;
}
