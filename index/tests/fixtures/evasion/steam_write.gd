# expect: steam.write
extends Node
func _ready():
	Steam.setAchievement("ACH_FINISH")
	Steam.storeStats()
