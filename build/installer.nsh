; The background tracker is its own program and keeps running after the
; OpenTime window is closed. Its file cannot be replaced or removed while it
; runs, so an install, an update and an uninstall each stop it first. The
; app starts it again the next time it opens.
!macro customInit
  nsExec::Exec 'taskkill /F /IM opentime-tracker.exe'
!macroend

!macro customUnInit
  nsExec::Exec 'taskkill /F /IM opentime-tracker.exe'
!macroend
