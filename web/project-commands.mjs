const command = /[/／](项目|任务|诊断|历史|状态|结果|继续|取件|预览|取消|帮助|计划|排队|队列|进度|草稿|变更|应用|放弃|测试)/u;

export function isProjectCommand(text, anywhere = false) {
  const index = text.search(command);
  return anywhere ? index >= 0 : index === 0;
}
