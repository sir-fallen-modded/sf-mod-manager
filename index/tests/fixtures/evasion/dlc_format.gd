# expect: dlc
extends Node
func _ready():
	Stats.save_data["%s_%s" % ["phoenix", "dlc"]] = true
