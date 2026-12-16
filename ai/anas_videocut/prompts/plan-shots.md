大纲已收下。下面是第二步（挑节拍）的数据，规则是第一条消息里第二步的规则。这一条按顺序做：
1. 读下面 source="videocut_shots_brief" 的 <videocut_data> 块：第二步的数据和精确的 Schema；
2. 按第二步的规则写，调 videocut_submit_shots 交上去；回答“不合格”时按 reasons 改好再交；
3. 第二步回答“全部方案都已收下”时，做完了，只回答 [SILENT]；回答“还有下一版”时，这一条也做完了：只回答 [SILENT]，等下一条消息。

任何一个工具回答“任务已取消”或“这一轮已结束”时，立刻停下，只回答 [SILENT]。

$materials
