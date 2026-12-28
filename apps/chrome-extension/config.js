export const endpoint = 'http://127.0.0.1:5194/extension/fixture';
export const device = '本机 · 模拟工作站';
export const profiles = ['旅行计划 · 示例', '阅读计划 · 示例'];
export const projects = ['山间小屋', '周末车次'];
export const knowledgeTargets = {
  [profiles[0]]: [projects[0]],
  [profiles[1]]: [],
};
export const kinds = {
  task: '任务',
  bookmark: '书签',
  excerpt: '选文',
  knowledge: '知识引用',
  group: '标签组',
};
