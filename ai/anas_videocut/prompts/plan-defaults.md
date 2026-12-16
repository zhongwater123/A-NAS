一轮规划第一条消息里各模式共用的说法（不发给模型的说明写在第一个记号之前）。

第一条消息由规划发起方拼成（ai/assistant/videocut-planner.py 的 entry）：plan-common.md、出两版的 versions、plan-stop.md、
两步的数据（$materials）、重剪的 recut、plan-step-1.md、plan-step-2.md，依次以空行隔开，模式没有的一段跳过。
这几个文件里的 $名字 由这里和模式自己的文件（plan-two-versions.md、plan-recut.md、plan-venus.md）的同名一段填上，
模式的文件说了的以它为准；$job_id、$token、$round_id、$target、$materials 留给发起方按这一轮填。
每段从 <!-- 名字 --> 那一行的下一行开始，到下一个记号为止，首尾的空行不算。

<!-- kind -->
剪辑规划

<!-- messages -->
这一轮分两条消息做：这一条给第一步（大纲）的数据

<!-- data_note -->

<!-- more_rules -->

<!-- shots_cut -->
程序定好了每个画面约几秒。你给每个画面挑节拍；程序按音乐把每个画面切成几个镜头，镜头卡在小节上；按你排的顺序挑出每个镜头用的节拍，从节拍开头取，一个画面的几个镜头再按拍摄时间先后放；高潮段每个画面尽量一个镜头，超过 6 秒才在小节上切开。

<!-- beats -->
- beats：从它的卡片里挑节拍，最合适的排前面，多列一两个备用；一个节拍只用一次；
