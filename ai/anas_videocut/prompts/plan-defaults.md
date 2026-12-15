一轮规划第一条消息里各模式共用的说法（不发给模型的说明写在第一个记号之前）。

第一条消息由规划发起方拼成（ai/assistant/videocut-planner.py 的 entry）：plan-common.md、出两版的 versions、
两步的数据（$materials）、重剪的 recut、plan-step-1.md、plan-step-2.md、plan-samples.md，依次以空行隔开，模式没有的一段跳过。
这几个文件里的 $名字 由这里和模式自己的文件（plan-two-versions.md、plan-recut.md、plan-venus.md）的同名一段填上，
模式的文件说了的以它为准；$job_id、$token、$round_id、$target、$materials 留给发起方按这一轮填。
每段从 <!-- 名字 --> 那一行的下一行开始，到下一个记号为止，首尾的空行不算。
规则的写法（编号、每条一行、“——”后写原因、只用术语表里的词）见 docs/specs/videocut-plan-prompt.md 的改动 6；
规则 1–34 的编号各模式相同，模式只换一条规则的内容，不加、不删编号。

<!-- kind -->
剪辑规划

<!-- messages -->
这一轮分两条消息做：这一条给第一步（大纲）的数据

<!-- data_note -->

<!-- cut -->
程序按配乐把每个画面切成几个镜头：按你排的顺序取用节拍，从节拍开头取影像，一个画面的几个镜头再按拍摄时间先后放；高潮段每个画面尽量一个镜头，超过 6 秒才在小节上切开。

<!-- beats -->
从它的卡片里挑节拍，最合适的排前面，再多列一两个备用；一个节拍只用一次 —— 用两次，成片里就有两个一样的镜头。
