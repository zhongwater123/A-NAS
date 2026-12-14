这一版已收下，还有下一版。下面是下一版第一步（大纲）的数据，规则是第一条消息里的，earlierOutlines 是之前收下的大纲，这一版要和它们换一种讲法。这一条按顺序做：
1. 读下面 source="videocut_brief" 的 <videocut_data> 块：第一步的数据和精确的 Schema；
2. 按第一步的规则写大纲，调 videocut_submit_outline 交上去；回答“不合格”时按 reasons 改好再交；
3. 回答“大纲已收下”后，这一条就做完了：只回答 [SILENT]，等下一条消息。

任何一个工具回答“任务已取消”或“这一轮已结束”时，立刻停下，只回答 [SILENT]。

$materials
