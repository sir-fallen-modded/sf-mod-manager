# expect: dlc
extends Node
func _ready():
	if not GlobalSteam.check_supporter_dlc_install():
		pass
