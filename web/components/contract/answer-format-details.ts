import { BsUiChecksGrid } from 'react-icons/bs'
import { LuListChecks } from 'react-icons/lu'

export const answerFormats = {
  linked: {
    title: 'Linked answers',
    tone: 'bg-primary-500/10 text-primary-700',
    hint: 'Chances total 100%',
    text: 'There can only be one correct answer, so answer odds must total 100%',
    Icon: BsUiChecksGrid,
  },
  independent: {
    title: 'Independent answers',
    tone: 'bg-teal-600/10 text-teal-700',
    hint: 'No fixed total',
    text: 'There can be multiple right answers, so each answer can resolve YES or NO independently',
    Icon: LuListChecks,
  },
}
