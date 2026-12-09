"""Synthetic input regression; no device writes and no real credentials."""
import importlib.util,sys,io,contextlib
from pathlib import Path
from unittest.mock import patch
p=Path(__file__).with_name('provision.py');spec=importlib.util.spec_from_file_location('provision',p);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with patch('builtins.input',return_value=' leading-ssid '):assert m.ask('',trim=False)==' leading-ssid '
with patch.object(m.getpass,'getpass',return_value=' synthetic-password '):assert m.ask('',secret=True,trim=False)==' synthetic-password '
with patch.object(m.getpass,'getpass',return_value=' synthetic-token '):assert m.ask('',secret=True)=='synthetic-token'
with patch('builtins.input',side_effect=['','ok']),contextlib.redirect_stdout(io.StringIO()):assert m.ask('')=='ok'
# Invalid input must not start the generator or esptool, and must not echo secrets.
values=iter(['s'*33,'synthetic-secret','http://127.0.0.1:8793','x'*32]);out=io.StringIO()
with patch.object(m,'ask',side_effect=lambda *a,**kw:next(values)),patch.object(m.subprocess,'run') as run,patch.object(sys,'argv',['provision.py','SYNTHETIC']),contextlib.redirect_stdout(out):
 assert m.main()==2;assert not run.called
assert 'synthetic-secret' not in out.getvalue() and 'x'*32 not in out.getvalue()
# 0.2.6: https:// passes validation (the generator is reached; a mocked failure stops before esptool); other schemes do not.
from types import SimpleNamespace
for url,ok in (('https://hotspot.example.test:8443',True),('https://nas.example.test',True),('ftp://nas.example.test',False),('https://'+'h'*93,False)):
 values=iter(['synthetic-ssid','synthetic-secret',url,'x'*52]);out=io.StringIO()
 with patch.object(m,'ask',side_effect=lambda *a,**kw:next(values)),patch.object(m.subprocess,'run',return_value=SimpleNamespace(returncode=1)) as run,patch.object(sys,'argv',['provision.py','SYNTHETIC']),contextlib.redirect_stdout(out):
  rc=m.main()
 assert (rc,run.call_count)==((1,1) if ok else (2,0)),(url,rc,run.call_count)
 assert ok or 'esptool' not in str(run.call_args_list)
 assert 'synthetic-secret' not in out.getvalue() and 'x'*52 not in out.getvalue()
print('Provision input: 10 behavior checks passed; no device writes')
