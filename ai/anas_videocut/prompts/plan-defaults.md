一轮规划的消息里各模式共用的说法（不发给模型的说明写在第一个记号之前）。

消息由规划发起方拼成（ai/assistant/videocut-planner.py 的 MESSAGES），每条只放它那一步的规则和样例，段与段空一行，模式没有的一段跳过：
- 第一条（第一步）：plan-common.md、出两版的 versions、这一轮的时长 length、数据（$materials）、重剪的 recut、plan-step-1.md、plan-sample-outline.md、now_outline；
- 第二条（第二步）：plan-shots.md、数据、重剪的 recut_shots、plan-step-2.md、plan-sample-shots.md、now_shots；
- 出两版的下一版：plan-next.md、数据、now_outline；再是 plan-shots-again.md、数据、now_shots。规则和样例前两条说过了，不再说。
这几个文件里的 $名字 由这里和模式自己的文件（plan-two-versions.md、plan-recut.md、plan-venus.md）的同名一段填上，
模式的文件说了的以它为准；$cutting、$cutting_shots（怎样剪）由 plan-cutting.md 填；$target、$materials 留给发起方按这一轮填。
每轮都变的内容从 length 才开始：它前面的文字各轮一字不差，模型服务才能从缓存里读。任务编号和 token 不进消息，由 MCP 服务器代传。
每段从 <!-- 名字 --> 那一行的下一行开始，到下一个记号为止，首尾的空行不算。
规则的写法（编号、每条一行、“——”后写原因、只用术语表里的词）见 docs/specs/videocut-plan-prompt.md 的改动 6；
规则 1–34 的编号各模式相同（28 已删，空着），模式只换一条规则的内容，不加、不删编号。

<!-- kind -->
剪辑规划

<!-- messages -->
这一轮分两条消息做：这一条给第一步（大纲）的数据

<!-- length -->
这一轮的成片约 $target 秒。

<!-- now_outline -->
现在只做第一步：写好大纲，调 videocut_submit_outline 交上去。

<!-- now_shots -->
现在只做第二步：挑好节拍，调 videocut_submit_shots 交上去。

<!-- data_note -->

<!-- cut -->
程序按配乐把每个画面切成几个镜头：按你排的顺序取用节拍，从节拍开头取影像，一个画面的几个镜头再按拍摄时间先后放；高潮段每个画面尽量一个镜头，超过 6 秒才在小节上切开。

<!-- beats -->
从它的卡片里挑节拍，最合适的排前面，再多列一两个备用；一个节拍只用一次 —— 用两次，成片里就有两个一样的镜头。
