# Run as Administrator.
# Reserves port 8088 for the account the listener runs as. The task runs as
# SYSTEM, which can listen without a reservation: this only stops other
# accounts from taking the port.
netsh http delete urlacl url=http://+:8088/ | Out-Null
netsh http add urlacl url=http://+:8088/ user="NT AUTHORITY\SYSTEM"
