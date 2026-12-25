import dayjs from 'dayjs'
import { useState } from 'react'

// A boost lasts 24 hours from its start time. The boost dialogs mount with the
// page, so keep only a day the buyer picked: a "now" saved here could be hours
// old by the time they pay.
export const useBoostStartTime = () => {
  const [pickedDay, setPickedDay] = useState<number>()

  return {
    getStartTime: () => Math.max(pickedDay ?? 0, Date.now()),
    // Takes the value of a date input, which is '' when the date is cleared.
    pickDay: (value: string) => {
      const day = dayjs(value).startOf('day')
      if (day.isValid()) setPickedDay(day.valueOf())
    },
  }
}
