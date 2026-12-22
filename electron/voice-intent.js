'use strict';

// 连续对话只接收“像任务”的语音，避免电视、旁白和周围闲聊直接变成桌面动作。
const TASK_INTENT_RE = /(打开|开启|启动|关闭|退出|切换|搜索|搜一下|查询|查一下|帮我|帮忙|我要|我想|撰写|写一篇|写一个|创建|新建|生成|制作|总结|分析|翻译|解释|介绍|播放|弹一首|唱一首|设置|调整|点击|输入|粘贴|复制|滚动|截图|截屏|录制|停止|暂停|继续|撤销|恢复|发送|保存|下载|安装|运行|执行|检查|测试|整理|删除|移动|重命名|提交|发布|构建|打包|什么|怎么|怎样|为什么|哪里|哪个|能否|能不能|天气|时间|日期|汇率|股价|open|launch|close|search|play|write|create|generate|summari[sz]e|analy[sz]e|translate|screenshot|stop|pause|continue|save|download|install|run|test|build|release)/i;

function compactVoiceText(text) {
  return String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

function isRepeatedVoiceNoise(text) {
  const compact = compactVoiceText(text);
  if (compact.length < 8) return false;
  for (let size = 1; size <= 4; size += 1) {
    if (compact.length % size) continue;
    const count = compact.length / size;
    const unit = compact.slice(0, size);
    if (count >= 4 && unit.repeat(count) === compact) return true;
  }
  return false;
}

function isActionableVoiceTask(text) {
  const raw = String(text || '').trim();
  const compact = compactVoiceText(raw);
  if (compact.length < 2 || isRepeatedVoiceNoise(raw)) return false;
  return TASK_INTENT_RE.test(raw);
}

function voiceListenPrompt(mode) {
  return mode === 'wake'
    ? '正在聆听，请说“Astra，打开系统设置”'
    : '正在聆听，请直接说出你的任务（例如：打开系统设置）';
}

module.exports = { compactVoiceText, isRepeatedVoiceNoise, isActionableVoiceTask, voiceListenPrompt };
